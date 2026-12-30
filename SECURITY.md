# Security Policy

## Reporting a vulnerability

Report a security vulnerability in **KyoubeAI** (this repository — the bootstrap CLI, the `kyoube.terminal`
and `kyoube.apps` plugins, `install.sh` and `update.sh`, and the Docker overlay) through GitHub's private
Security Advisory feature:

**<https://github.com/KyoubeAI/KyoubeAI/security/advisories/new>**

Do not open a public issue for a security vulnerability. We aim to acknowledge a report and set a
disclosure timeline within **7 days**.

A vulnerability in **the core itself** (Paperclip — the upstream host this project runs `FROM` a
published image, rebranded, themed and with the build-time fixes listed under [Trust zones](#trust-zones))
is out of scope here, except for those fixes; report it upstream instead (see
[Out of scope](#out-of-scope) below).

## Scope

KyoubeAI is a Docker overlay on the upstream core:
a Postgres 17 cluster, the four Kyoube plugins (`kyoube.terminal`, `kyoube.apps`, `kyoube.files`, `kyoube.studio`), and the `kyoube`
bootstrap CLI that renders config, installs the plugins, installs harnesses, and runs diagnostics. Every
Kyoube feature is a plugin; the image changes the core only at build time, by the rebrand, the theme and
a short list of fixes (see [Trust zones](#trust-zones)). So this document describes the security
properties of the overlay, not of the core's own auth, sessions, board API, or MCP tool gateway.

## Trust zones

KyoubeAI's design rests on three zones of trust, each with a different guarantee:

1. **The core.** Upstream, pinned by exact version (`KYOUBE_CORE_VERSION`, bumped in lock-step
   with `@paperclipai/plugin-sdk`), and not changed at run time. It provides authentication, sessions,
   company membership and roles, the activity log, the board API, and the plugin host. Its own security
   model (auth, deployment modes, the MCP tool gateway) is documented upstream — see
   [Out of scope](#out-of-scope). The image build does change it in three ways: the rebrand and the
   theme (presentation only, `docs/branding.md`, `docs/theme.md`), and the fixes in
   `docker/core-patches/patches.mjs`. Seventeen of those fixes wait for upstream: ten in the served UI
   (the first-run wizard's "Skip for now", and display fixes for the pi and Hermes task chat), one in
   the Hermes adapter's server source (`hermes-quiet-default`: an unset Quiet output passes Hermes
   `-Q`, as the agent form already showed), and six in the core's own Claude subscription sign-in
   (`setup-token-*`, upstream PR #17276, issue #17868), without which it fails with the Claude Code
   the image ships: the sign-in terminal gets a 50×1000 window, and when the raw stream holds no token
   the runner parses the screen that stream draws (`docker/core-patches/setup-token-screen.mjs`).
   That last one keeps the sign-in's output in memory for longer: the whole stream instead of only
   what follows the prompt, bounded at 64 KiB like the core's own buffers and dropped the moment the
   token binds; it is never logged or written to disk, and the token still has to sit between the
   core's two exact anchor lines. Core 2026.1117.0 carries two earlier fixes itself, so 1.19 deleted
   their entries: `child-stdin-closed-early` (upstream PR #14057: a harness CLI that exits or closes
   its input before reading the prompt no longer crashes the server with an unhandled `EPIPE`) and
   `setup-token-copy-hint` (upstream PR #15550: the prompt parser skips Claude's "Hold Shift…" copy
   hint). The two Claude sign-in patches of 1.1–1.14 (`anthropic-signin-setup-token` and
   `anthropic-signin-inference-probe`) were deleted in 1.15: from core 2026.1023.0 the server runs
   `claude setup-token` itself, under a terminal it controls, with the provider's API-key variables
   cleared, takes the code the person pastes in the browser, writes the one-year token to the
   attempt's own folder with mode 600, and no longer checks it against the usage endpoint. (The agent
   Test route fix that 1.1 also carried, `adapter-test-unsaved-harness-switch`, is upstream since core
   2026.1001, upstream commit 9335b7d, and was deleted.) Each patch has to match the core's code exactly once, or
   the image build fails and names the patch, so a core bump cannot carry one over silently. A flaw in
   one of these patches is in scope here. The other fifty-eight entries of `patches.mjs` are
   standing: licensing, user groups,
   need-to-know visibility, agent questions, assistant connections, company deletion, agent tools and
   keys, operators' agent setup, feedback sharing, the New task dialog's files message and new agents'
   default to the CLI adapters. They are described in their own sections
   ([Groups](#groups), [Visibility](#visibility), [Assistant connections](#assistant-connections),
   [Who can delete a company](#who-can-delete-a-company),
   [Who can run an agent's tools](#who-can-run-an-agents-tools), [Who sets up agents](#who-sets-up-agents),
   [Feedback votes stay on the instance](#feedback-votes-stay-on-the-instance), `docs/licensing.md`
   for the user limit, `docs/architecture.md` for the files message and `docs/operations.md` for the
   CLI adapters), and a flaw in any of them is in scope too.
2. **Kyoube plugins — trusted code.** `kyoube.terminal`, `kyoube.apps` and `kyoube.files` are first-party
   code, reviewed and shipped with the image, running as core plugin workers. The apps plugin holds its
   **own** database credential — the `kyoube` Postgres login role (`LOGIN NOSUPERUSER NOCREATEDB CREATEROLE NOINHERIT`,
   created once by `docker/postgres-init/01-kyoube.sh`) — which owns the separate `kyoube` database and
   has **no** privilege on the `kyoubeai` database at all (`REVOKE CONNECT ON DATABASE kyoubeai FROM
   PUBLIC`, and `kyoube` is never granted it). A compromise of a Kyoube plugin cannot reach the core's
   own data through that credential; it is still, however, trusted code running inside the same
   container as the core, with everything that implies (see [Terminal](#terminal) below). The files
   plugin holds no credential at all: it reads and writes project folders on the home volume as the
   container's `node` user, within the bounds described under [Files](#files).
3. **Apps — untrusted, sandboxed code.** An app is one HTML document, typically written by an agent,
   that a person with schema access chooses to publish. It runs in a browser iframe with an opaque
   origin and a restrictive Content-Security-Policy, and every data call it makes is re-authorised
   under the identity of the person *viewing* the app, never the app's own. See [Apps](#apps) below for
   exactly what that sandbox does and does not cover.

## Who can delete a company

Deleting a company (**Delete Organization** on the Organizations page,
`DELETE /api/companies/:companyId`) terminates its agents and removes everything the core holds for
it: tasks, comments, documents, projects, agents, secrets, memberships, costs and the activity log.
Its Apps data, in the separate `kyoube` database, is left behind, orphaned: its `kyoube_meta` rows
and its `c_<hex>` schema with every table in it. Only restoring a database backup
(`scripts/restore.sh`, which takes the whole instance back to that backup) brings the company back.
The core lets any member but a viewer delete it. KyoubeAI's standing core patch
`company-delete-owner-only` refuses it with a 403 (`company_delete_admin_required`) unless the person
is an instance admin who is a member of the company (any role) or holds `users:manage_permissions`
in that company. That is the grant the core asks before a person manages members, roles and the
skill and Inbox agent policies, and by default only owners hold it, so an owner who gives it to
someone lets them delete the company too. An instance admin who is no member is refused before the
patch, by the core's own company check, which takes a person's companies from their active
memberships only. Agents were already refused (the route is board-only). The page still offers
Delete Organization to operators and admins; when the route refuses them, the confirmation stays on
screen and nothing says why. The core's `PAPERCLIP_ENABLE_COMPANY_DELETION` setting is not enforced:
the core only reports it in its health answer, and it is off by default outside local mode, so
enforcing it would take deletion away from owners too. Archiving a company and changing its settings
stay open to any member but a viewer, as in the core; an archived company can be restored.

This rule holds for the route only. The [Terminal](#terminal) is open to owners and admins by default
and is full instance access; agents run as the same user, with root in the container, and can read the
server's database URL and board key (same section); and anyone who may give an agent work,
operators included, can ask it to run commands ([Who sets up agents](#who-sets-up-agents)). So an
admin with the Terminal, or an operator acting through an agent, can still remove a company outside
the route.

## Who can run an agent's tools

Agents use tools: those plugins add, such as the Apps plugin's Data, app, decision and connection
tools (`kyoube.apps:data_insert`, `kyoube.apps:connections_call` and the rest), and those the core's
tool gateway serves, such as connected MCP servers and the GitHub and Slack tools. The core offers
two routes that run them for an agent, and on both the request names the agent, run and company:

- `POST /api/plugins/tools/execute` runs one plugin tool;
- `POST /api/tool-gateway/sessions` opens a tool session for the run, whose token then lists and
  calls every tool the agent may use (`GET /api/tool-gateway/tools`,
  `POST /api/tool-gateway/tools/call`).

For an agent the core takes the company and agent from its key, or refuses a request naming another,
and the run too when its key carries one. For a person it checks only that they may act in that
company (any member but a viewer) and that the named agent and run belong to it; a session also needs
the run to be running. The tool then runs as the agent: Apps applies that agent's data access, not the
person's, and the gateway calls that agent's connections. Groups, which decide who may give an agent
work, are not asked. So on the core alone a member who is not a viewer, an operator whom a group keeps
away from an agent included, can write that agent's Data tables or call its connections with an API
request of their own, given the id of one of that agent's runs (for a session, a run in progress; run
ids reach members in live updates). Nothing in the app makes such a request. Both routes are the same
in every core KyoubeAI has shipped that was read for this (2026.916.1, 2026.1023.0 and 2026.1117.0).

Since 1.20.1, two standing core patches refuse every person on these routes with a 403 before the
request is read, owners, instance admins and the local board included: `tool-execute-agents-only`
(`plugin_tool_agent_only`) and `tool-session-agents-only` (`tool_session_agent_only`). An agent's
own calls and sessions are unchanged. The core's UI uses neither route, so nothing a person does in
the app changes; a script that opened sessions with a board API key, as the core's own MCP guide
shows for demos and debugging, now gets the 403. A person still reaches the same tables, apps and
connections through the Apps plugin's own routes (the Data page, apps and the assistant
connections), as themselves and at their own data level.

A person could still become the agent with a key of its own. The core lets anyone who may manage
agents (`agents:create`: owners and admins, and on the core alone operators by default) create an API key for any agent
of the company (`POST /api/agents/:id/keys`, the agent page's **Create API Key**), and the key
authenticates as the agent. The core takes the key's creator as its responsible user and limits some
of what the key reads to what that person may see, but on the two tool routes the key is the agent:
the Apps tools run with the agent's data access and the gateway calls the agent's connections,
whatever the person's groups say. Since 1.20.2 the standing core patch `agent-key-admins-only`
refuses to create one with a 403 (`agent_key_admin_required`) unless the person is an owner or admin
of the agent's company, an instance admin who is a member of it, or the local board. Core 2026.1207.0
makes an agent's key in two more places, which ask only `agents:create` (and, for an agent that
exists, `agent_config:update`): connecting an agent through the headless API
(`POST /api/companies/:companyId/agents/connect`, which finds or creates the agent by name and answers
the new key), and approving a CLI sign-in that asked for an agent key
(`POST /api/cli-auth/challenges/:challengeId/approve`, whose CLI then holds the key). The standing core
patch `agent-key-connect-admins-only` refuses both on the same terms, with the same 403, before the
agent is created or the key is made. Each asks the
person's role in that company rather than a grant: since 1.21 an admin's default grants differ
from an operator's: an admin holds `agents:create`, `agents:configure`, `skills:create`,
`environments:manage`, `tools:manage_connections`, `tools:manage_runtime`, `tools:admin` and
`joins:approve`, which an operator no longer does, and an operator holds `tools:view_audit` and
`audit:view_agent_actions`, which an admin's defaults leave out. `users:manage_permissions` is the
owner's alone. To let an operator create keys, make them an admin. Listing and revoking keys, and keys
made before the update, are unchanged: the agent's key list (`GET /api/agents/:id/keys`) gives the
user id of the person each key was made for, and anyone who may manage agents can revoke one. The
agent page still offers **Create API Key** to operators, and its code shows no message when the
route refuses them.

That closes the quiet way: a key works until it is revoked and changes nothing on the agent. It does
not stop a person who may configure or create agents from getting an agent's credentials. The core
refuses a change to an agent's command, its environment or a `process` adapter only when an agent
asks, not a person (`routes/agents.js:2106-2110` and `:2145-2147`), so such a person can set the
command an agent runs, or create a `process` agent with one. The agent's next run hands that command
the agent's run token (`PAPERCLIP_API_KEY`, valid for 48 hours) and runs it as the server's user, who
can read the server's environment and has `sudo` ([Terminal](#terminal)): the database credentials,
`BETTER_AUTH_SECRET` and the board key, and with them every company on the instance. The core logs
the change on the agent (`agent.updated` in the activity log). So whoever may set up agents is
trusted with the whole instance: on KyoubeAI, owners and admins, and an operator only where an owner
has given them the permission ([Who sets up agents](#who-sets-up-agents)). Anyone who may give an
agent work, operators included, can also ask it to run commands, since agents are not contained
inside the container. A tool session opened before 1.20.1 stays valid until it expires (15 minutes
by default, an hour at most) or its run ends.

### Who sets up agents

Setting up an agent sets the command it runs, so on KyoubeAI owners and admins set agents up, and
operators do not. Since core 2026.1023.0 (KyoubeAI 1.15) the core's Operator role holds eight
permissions that set an agent up: `agents:create`, `agents:configure`, `skills:create`,
`environments:manage`, `tools:admin`, `tools:manage_connections`, `tools:manage_profiles` and
`tools:manage_runtime`. Since 1.21.0 standing core patches (sixteen since 1.23.0) keep them from
operators, who hold six: `users:invite`, `tasks:assign`, `tools:use`, `tools:view_audit`,
`audit:view_agent_actions` and `commentary:view`. As in the core, a membership role of `member`, an empty role or a role the core
does not know is an operator. Owners, admins, instance admins and the local board are never refused
by these patches. Viewers get the core's own answers, and so do agents except at one place: an agent
holding `joins:approve` also needs `agents:create` to approve an agent's join request (below). The
patches hold without the licence.

- **Defaults and invitations.** `operator-defaults-no-agent-setup` takes the eight out of the
  operator's default list (`grantsForHumanRole`, `services/company-member-roles.js`), which the core
  reads for new invitations, company copies and its start-up backfill.
  `operator-invite-no-agent-setup` drops them from what an invitation gives a person who joins as an
  operator, so an invitation sent before 1.21.0, which carries fourteen permissions, gives the six.
- **Role changes.** A role change to operator (`PATCH /api/companies/:companyId/members/:memberId`,
  which the core's members page sends) removes every permission the operator role does not hold,
  `joins:approve` and `users:manage_permissions` included, and keeps the six as they are (a
  `tasks:assign` grant that groups scoped stays scoped). A change to admin or owner gives that role's
  default permissions at once, where the core gives them at the next start
  (`operator-role-change-grants`). The core's `PATCH …/members/:memberId/role-and-grants`, which sets
  a role and a list together, is unchanged.
- **The core's own checks.** Without the eight, the core refuses an operator creating an agent or
  changing its configuration, and what it ties to `agents:create`: pausing and resuming an agent
  (Studio's **On duty** switch then says "Could not pause the agent" or "Could not resume the
  agent"), terminating or deleting it, its runtime state and task sessions, and listing and revoking
  its keys. Connections for the company or its agents (an email inbox among them), tool profiles, the tool
  runtime and tool administration follow the four `tools:*` permissions; a person's own personal
  connections (their AI account, their tool apps) stay open to any member but a viewer. Core
  2026.1117.0 never checks `environments:manage`: its environments are for instance admins only
  (`routes/environments.js:298`).
- **Where the core asks for none of them.** A patch adds the check in each of these places, and
  refuses with a 403 whose remediation is "Ask an owner or admin of the company.":
  - deciding an agent's hire (`POST /api/approvals/:id/approve` and `/reject` of a `hire_agent`
    approval) needs `agents:create` (`hire-decision-agent-setup`, `hire_decision_agent_setup_required`).
    A plugin deciding one for a person through the plugin host's approvals API gets a plain error
    (`plugin-hire-decision-agent-setup`). Other approval types are unchanged;
  - approving an agent's join request needs `agents:create` as well as `joins:approve`
    (`agent-join-approval-agent-setup`, `agent_join_agent_setup_required`), for a person and for an
    agent holding `joins:approve` alike. A person's join request is unchanged;
  - a person's company import needs `agents:create` when it creates agents
    (`import_agent_create_required`) and `agents:configure` when it replaces them
    (`import_agent_configure_required`). Both import routes behave alike for a person: the full route
    (`POST /api/companies/import` and the chunked transfer's apply, through `import-agent-setup` and
    `import-agent-update-hook`) and the safe route (`POST /api/companies/:companyId/imports/apply`,
    through `safe-import-agent-setup`, which refuses the replace strategy, so only the create check
    applies there). Both ask an instance admin for an import into a new company (the core's 403
    "Instance admin access required", which an owner or admin who is not an instance admin gets too).
    A person's import on either route that would write company skills needs `skills:create`
    (`import-skill-changes-need-skills-create`, `skill_change_skills_create_required`): the core
    writes every `SKILL.md` in a bundle that includes skills or agents as a company skill, creating
    it, adding it beside an existing one or, with the replace strategy, replacing it, without asking
    for a permission. The check runs before anything is written. It also asks when the skip strategy
    would keep every skill of the bundle as it is, since telling that case apart needs the core's
    private rules. An import that touches no agent and no skill is unchanged, and so are agents on
    the safe route. On the full route an import sent with `?async=1` is answered with a job at once,
    so a refusal there shows as a failed import job whose error is the refusal's message, not as a
    403;
  - creating or changing a company skill (creating, editing, importing, installing, removing,
    resetting or updating one, its versions and its sources) needs `skills:create`, which the core
    does not enforce (`skill-changes-need-skills-create`, `skill_change_skills_create_required`).
    The core treats saving a skill's test inputs and test-run templates as an edit (`skills.edit`),
    so that needs it too. Running a skill's test, cancelling or deleting a test run, and reading
    skills are unchanged, and agents keep the core's skill policy;
  - approving or declining a skill a connected app publishes over MCP (core 2026.1202.0 and later,
    **Skills from connected apps** on the Skills page;
    `POST /api/companies/:companyId/mcp-skills/:skillId/approve` and `/decline`) needs
    `skills:create` (`mcp-skill-review-needs-skills-create`, `skill_change_skills_create_required`,
    with the same message as a skill change). The core asks only whether the person may change
    skill settings and lets a missing grant through, and its company skill policy allows every
    person by default, while an approved skill goes into the runs of every agent that uses that
    app, with the tools it asks for pre-approved when the person approved them too. The check runs
    after the core's own refusal and before the policy; reading those skills is unchanged;
  - the onboarding seed (`POST /api/companies/:companyId/onboarding-seed`) creates or renames an
    agent only for someone who may create agents (`onboarding-seed-agent-setup`,
    `onboarding_agent_create_required`). A seed that names no agent is unchanged.
- **Inviting agents.** Creating an invitation that lets an agent join needs `agents:create`
  (`agent-invite-needs-agents-create`), where the core asks only `users:invite`: an invitation whose
  `allowedJoinTypes` is `"agent"`, or `"both"`, which the API uses when a request names none, made
  through `POST /api/companies/:companyId/invites` or the OpenClaw invite prompt
  (`POST /api/companies/:companyId/openclaw/invite-prompt`). Whoever files an agent's join request
  through an invitation gets a one-time secret that claims the agent's API key once the request is
  approved, so with an agent invitation an operator could file the request, wait for an owner or
  admin to approve it and act as the agent. An operator gets a 403
  `agent_invite_agent_create_required`, whose remediation is to invite people with `"human"` (the
  core's invite page already sends it for people) and to ask an owner or admin to invite agents, and
  nothing is created. Owners, admins, instance admins, the local board and an operator an owner gave
  `agents:create` invite agents as before. Invitations of people, agents' own invitations and the
  plugin host's invitation API are unchanged. Invitations made before 1.21.0 stay valid until they
  expire or are revoked: `GET /api/companies/:companyId/invites?state=active&limit=100` lists a
  company's pending invitations with their `allowedJoinTypes` and their sender (`invitedByUserId`,
  `invitedByUser`), and `POST /api/invites/:inviteId/revoke` revokes one.
- **Agents that join through an invitation.** An agent invitation carries any permissions its sender
  names; on approval the core gives the new agent all of them, with the defaults every new agent
  gets. `agent-join-grants-within-inviter` gives the agent only the named permissions the sender
  holds in the company at approval, unless the sender is an active owner or admin of the company, an
  instance admin, the local board or no person, whose invitations are unchanged. The core's defaults
  for a new agent stay, and the other named permissions are left out without a message: the join
  still succeeds. This covers agent invitations operators made before 1.21.0. An invitation an
  agent or a plugin made names no person as its sender, so an agent that joins through it gets every
  permission it names, `users:manage_permissions` included, with which the agent's key could make any
  member an owner.
- **The one-time cleanup.** The core's start-up backfill only adds a member's missing defaults, so it
  never takes anything from people who were operators before the update. `operator-setup-cleanup`
  does, once: at the first start of 1.21.0 it calls `/opt/kyoube/core-patches/operator-setup.mjs`,
  which removes every permission outside the operator role's six from every person whose membership
  role is operator, in every company and whatever the membership's status, so a suspended or pending
  operator does not get them back when reactivated. The six stay as they are, at any scope. That is
  the rule of a role change to operator, and it covers the eight and also owner and admin
  permissions, such as `joins:approve` and `users:manage_permissions`, that people the core made
  operators before 1.21 kept, since the core's role change kept every permission. Owners', admins',
  viewers' and agents' permissions are untouched. In the same transaction it records that it ran, in
  the core's database (table `kyoube_once`), and once that commits it logs `[kyoube] operators:
  removed <rows> permissions outside the operator role from <people> people in <companies> companies
  (once)`. Later starts find the record and change nothing, so a permission an owner gives an
  operator after the first start lasts across restarts. The cleanup cannot tell a role default from
  a permission an owner gave an operator deliberately before the update: those are removed too,
  whichever permission they are. If it fails, nothing is changed and the server does not start
  (`KyoubeAI server failed to start` in the log, exit code 1), so it never serves with operators
  still holding a permission outside the six; the next start tries again. `./update.sh --rollback`
  restores the pre-update backup, the whole database, so the operators' permissions and the
  cleanup's record come back together, and updating to 1.21.0 again runs the cleanup again. Going
  back to an earlier image without restoring the backup keeps the record, so updating again does
  not run the cleanup again.
- **Exceptions.** To let one person set up agents, make them an admin. An owner, or anyone holding
  `users:manage_permissions`, can instead give an operator any of the eight through the core's API,
  `PATCH /api/companies/:companyId/members/:memberId/permissions`, which replaces the person's whole
  list (`docs/groups.md`, "Operators", has the request); the core has no page for one person's
  permissions. Such a permission lasts across restarts, and a later role change to operator removes
  it again. An operator given `agents:create` this way still cannot create an agent's API key
  ([above](#who-can-run-an-agents-tools)).

This keeps operators from setting agents up, not from the server. Anyone who may assign tasks,
operators included, can set a project's, a task's or an execution workspace's provision, teardown
and runtime-service commands, which run on the server as its user: the core maps
`project:write_workspace` to `tasks:assign` and refuses only agents
(`routes/workspace-command-authz.js:61`). Anyone who may give an agent work can ask it to run
commands. Operators can still propose agents: they can file a `hire_agent` approval
(`POST /api/companies/:companyId/approvals`), and an agent can still ask to be hired; owners and
admins decide. A `hire_agent` approval can carry any configuration, a `process` command included, and
an operator can request a revision of one and resubmit it, so whoever approves a hire should read
the configuration they approve. That owners and admins decide holds only while the company's
`requireBoardApprovalForNewAgents` setting is on: without it the core creates an agent's hire at
once, and any member but a viewer can change it (`PATCH /api/companies/:companyId`), so owners should
check it now and then. Whoever files an agent's join request can claim the agent's API key once an
owner or admin approves it, and the new agent holds the core's defaults for new agents, among them
`agents:configure`, `skills:create`, `tools:manage_connections`, `tools:manage_profiles` and
`tools:manage_runtime` company-wide (`lib/agent-permissions.js`), and what its invitation names, as
far as the sender could give it (above). So whoever approves an agent's join request should read the
permissions its invitation names and know who filed the request. A person an owner gave
`agents:create` alone can add company skills through a teams-catalogue install
(`POST /api/companies/:companyId/teams/catalog/:catalogId/install`): the core asks only
`agents:create` there and imports the catalogue team's bundle, its company skills included, without
asking for `skills:create` (`routes/teams-catalog.js`, `services/teams-catalog.js`). With the
experimental Dot binding on (`enableOpenAiDot`), pairing a ChatGPT Dot with a
Dot runner agent (provider `openai_dot`), and revoking the pairing, are open to any signed-in member
but a viewer (`/api/companies/:companyId/agents/:agentId/dot-binding`); creating a Dot's invitation
needs `agents:create`. The core's pages may still show operators **New agent** and agent settings; the
core refuses the request, with its own message. So an operator is still trusted with the server.
Invite people you do not trust that far as viewers: the core's company check refuses a viewer's
writes, whatever permissions they hold.

## Terminal

Company **owners and admins** (the roles are configurable under **Settings → System plugins →
Kyoube Terminal**) get a browser terminal into the `app` container as the `node` user — this is **full
instance access**: the Postgres superuser password, every agent harness's stored credentials, the
board API key, and the ability to run anything the container's user can run. It is not a sandboxed or
scoped surface, and it is not intended to be one; treat it exactly like shell access to the whole
deployment, and keep `allowedRoles` tight.

Since 1.1 the `node` user has passwordless `sudo` inside the container. The server, its agents and every
Terminal shell run as `node`, so agents have root in the container too, and so does whoever may set the
command an agent runs (`agents:configure` or `agents:create`: owners and admins, and an operator only
where an owner has given it; see [Who can run an agent's tools](#who-can-run-an-agents-tools) and
[Who sets up agents](#who-sets-up-agents)) or a workspace's commands (anyone who may assign tasks,
operators included), or may ask an agent to run one. This is a small step from the
trust that already existed: `node` owns the core's code in `/app` and can read the server's environment,
including the database credentials and `BETTER_AUTH_SECRET`. The boundary is the container itself: it is
not privileged, keeps Docker's default seccomp and AppArmor profiles and a `pids_limit`, and the compose
file adds no capabilities beyond Docker's defaults. Root in the container (which `sudo` reaches) holds
those defaults, `NET_RAW` among them, so it can open raw sockets, for example to spoof traffic on the
Docker network. If you do not need that, drop it in an untracked `docker-compose.override.yml`; `sudo`
and the Terminal work the same without it:

```yaml
services:
  app:
    cap_drop: [NET_RAW]
```

`/kyoubeai/.local/bin` is first on the `PATH` of the server, every agent and every Terminal shell, and
agents can write there, so anything placed in it shadows any command of the same name, not only
harnesses. That is the same trust as a harness's own settings files such as `~/.claude/settings.json`.
The container's start-up and the server's own Node are the exception: they run the image's programs by
absolute path, so a `node` or `chown` installed there cannot stop the container starting. So are
`scripts/backup.sh` and `scripts/restore.sh`: the containers they run `tar` in mount the home volume, as
root, so they start `/bin/sh` by absolute path with the system directories as their only `PATH`, and
no `sh`, `tar`, `gzip` or `rm` placed in `.local/bin` runs while the volume is backed up or restored.
Codex's sandbox bypass stays on, because its own sandbox cannot run in a container.

Up to 1.22, no process KyoubeAI's own Antigravity adapter (`antigravity_local`) started (a run, the
model list, the environment test) inherited the server's `DATABASE_URL`, `KYOUBE_DATABASE_URL`,
`BETTER_AUTH_*`, `KYOUBE_BOARD_API_KEY` or `POSTGRES_*` variables, and its run metadata recorded only
the environment the adapter set itself, with the password of any `scheme://user:password@host`
masked. 1.23 removes that adapter: Antigravity agents run on the core's own Antigravity, and those
properties were the adapter's own.

**Trusted runtime host.** `KYOUBE_TRUSTED_RUNTIME_HOST` defaults to `auto`: the entrypoint
(`docker/entrypoint.sh`) exports `PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST` set to the container's hostname,
which tells the core that this container is a host where local tools may run. The core only checks it on
an authenticated, public instance (`KYOUBE_DEPLOYMENT_EXPOSURE=public`); on a private one, the default,
nothing depends on it. On a public instance it gates two things. The first is enabling and running local
stdio MCP connections, which the server runs inside the container as `node`. Registering the commands
they may run (`POST /api/companies/:id/tools/stdio-templates`) is not gated by it: that takes
`tools:admin`, checked by the core's `assertToolsAdmin`, which an instance admin and the core's local
implicit actor pass as well, with or without a trusted host. The second is the server-host sign-in for
subscription connections (Claude, Codex, Grok) in Connections, with its command run in the container's
Terminal. By default the owner and admin roles hold `tools:admin`. The core gives it to the operator
role too since core 2026.1023.0 (its `company-member-roles`), and KyoubeAI keeps it from operators
since 1.21.0 ([Who sets up agents](#who-sets-up-agents)). Because `node` has passwordless `sudo`, those commands run as a
user that can become root in the container. That is the same trust as the Terminal, whose `allowedRoles`
default to owner and admin, and as `agents:configure`, which the same two roles hold and which can
already set the command an agent runs.

To turn it off, set `KYOUBE_TRUSTED_RUNTIME_HOST=` (empty) in `.env` and run `docker compose up -d`. On
a public instance the core then refuses to enable local stdio MCP connections and to run them, and
server-host subscription sign-in is unavailable; an API key, or a harness's own login made in the
Terminal, still works. A private instance behaves the same either way. Any other value is used as the
host id itself, and a `PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST` set directly in a compose override wins.

Every session open and close, and an access denial (at most one line per user and kind per minute,
so a page polling a forbidden action cannot flood the log; every call is still refused), is recorded in the company's activity
log — **keystrokes and terminal output are never logged**, only that a session existed and who opened
it. If the line for an open cannot be written, the new shell is closed and the open fails, so no shell exists
without its audit entry. Every terminal action (`open`, `attach`, `wait`, `input`, `resize`, `close`, `list`, `kill`) re-derives the
caller's identity from the actor the core supplies and re-checks their company role against
`allowedRoles` on every call, bound to that session's own company.

**Where that role check comes from.** `terminal.open` reads the caller's role from the core's
members API **every time**, bypassing (and refreshing) the 30-second membership cache described
under [Data](#data): opening a terminal is full instance access, so it is never granted on a cached
answer. `attach`, `wait`, `input`, `resize`, `close`, `list` and `kill` take the cached answer, because each
one acts on a session this user already opened. Plainly: a demoted or removed admin cannot open a
new terminal from the moment the change lands, and can keep typing into a session they already have
open for **at most 30 seconds** after it — less, if any `terminal.open` in that company refreshes the
cache sooner. The session's shell is not killed by the role change itself; it keeps running until
someone kills it (`terminal.kill`, available to any allowed role in the company) or the idle sweep
closes it, 30 minutes idle by default.

**`terminal.can_open` is advisory, not an authorization check.** The terminal plugin registers a UI
data read, `terminal.can_open`, that takes a `companyId` and a `userId` and answers whether that user's
company role is in the terminal's `allowedRoles`. The core's plugin data-provider API carries no
actor context, so the worker cannot verify that the caller is the user it is being asked about: anyone
who can perform the read can ask about any user id. The host confines that to company membership — a
data read is scoped to a company the caller belongs to — so the exposure is that one member of a
company can learn whether another member of the same company holds a role allowed to open a terminal.
No credential, no session content and no capability is disclosed. The answer is used for one thing:
whether the Terminal entry appears in that user's sidebar. It grants nothing. Every terminal action
re-derives the caller's identity from the host-supplied actor and re-checks the role against
`allowedRoles` through the members API — `terminal.open` against a fresh read of it on every call,
`attach`/`wait`/`input`/`resize`/`close`/`list`/`kill` against the 30-second cached one (see above), each
additionally bound to the session's own company — so a forged `userId` in the data read cannot open,
reach or reveal a terminal session.

Terminal output is pulled, never pushed: the page polls `terminal.wait`, which is bound to the
session's owner and company exactly like `attach` (a session in another company answers `not_found`,
another user's `forbidden`), so there is no per-session secret to guard and no channel that could be
listed or guessed. The SSE stream channel the original design relied on is gone: upstream core
(2026.831.1 through 2026.1012.0) never wires its plugin stream bridge (the route answers 501), which is why the terminal
does not use it.

## Data

Every company gets its own Postgres schema (`c_<company uuid, hex>`) and its own `NOLOGIN` role
(`kyoube_c_<hex>`) that owns that schema and nothing else, and no other company's role holds any
privilege on it. Every operation on a company's rows — through the `kyoube.apps:data_*` tools, the
REST routes, or an app's runtime calls — runs inside a transaction that sets a statement timeout,
sets `search_path` to that schema (then `pg_temp`), and takes the company's own role before touching
anything. What that isolation rests on depends on who writes the statement:

- **The plugin's own statements** (every `data_*` tool but read-only SQL, the REST routes, an app's
  calls). The statement is built by the plugin from checked names and bound values; the caller
  supplies values, never SQL text. Its session is logged in as the plugin's login role, `kyoube`,
  which can take any company's role and owns the plugin's metadata, and the plugin itself drops back
  to that role inside the same transaction to write the audit row. Postgres would not stop a
  statement in that session from changing role. So here the isolation rests on the plugin writing
  those statements correctly.
- **Read-only SQL**, where the caller writes the statement. The session logs in as the company's
  reader, which can take no other company's role, so here the isolation of rows and of the
  plugin's metadata holds at the Postgres level, whatever the statement says (below).

The plugin's metadata (`kyoube_meta`) is read and written as the login role, filtered by company in
the plugin's own SQL.

- **Access levels** are `none < read < write < schema`, held per person (via their company role, or a
  user group's level, see [Groups](#groups)) or per agent (an explicit grant, defaulting to `none`), set
  under **Company Settings → Data access**.
- **UI data reads are advisory, not an authorization check** — the same shape of residual as
  `terminal.can_open` above. The plugin's UI-facing reads (`data.tables`, `data.table`, `data.rows`,
  `data.count`, `data.access`, behind `DataPage.tsx`, `SidebarEntry.tsx`, and the apps gallery's
  `AppsPage.tsx`/`AppsSidebarEntry.tsx`) build their actor from `params.userId`, which is
  client-supplied, not host-authenticated: the core's plugin data-provider bridge passes it straight
  through instead of deriving it from the signed-in session the way an action call does. This is safe
  only because a read needs no more than `read`-level access, which every company member already
  holds, and because the core's own company-membership check gates the read before it ever reaches
  the plugin worker — that gate is the real authorization, not the identity the read reports. Every
  mutation and schema change instead takes its actor from the host-authenticated action context,
  exactly as every Terminal action does.
- **Read-only SQL (`data_sql_select`, `POST /sql`).** A statement must be exactly one `SELECT` (CTEs
  and `UNION [ALL]` included) with no locking clause, at most 20,000 characters, with at most 50 bound
  parameters, returning at most 1,000 rows within a 5-second statement timeout. It may name only that
  company's own active tables, written as bare names — a schema-qualified name of any kind, a Postgres
  catalog relation, `information_schema`, `kyoube_meta`, and another company's schema are all rejected
  before the query runs. It may call only an allowlist of pure builtin functions (common aggregate,
  string, math, date/time, JSON, array and window functions, documented in the Kyoube Data skill);
  every other function is rejected, and no `pg_*` function is on the list at all. It may cast only to
  a list of types: `text`, `varchar`, `char`, the integer, `numeric` and floating-point types,
  `boolean`, `date`, `time`, `timetz`, `timestamp`, `timestamptz`, `interval`, `json`, `jsonb`,
  `uuid` and `bytea`, and their arrays written with `[]`, without a schema. Every other type is
  refused, among them the `reg*` types and their arrays (`_regclass`), `oid`, `name`, `aclitem` and
  `xml`, whose input reads the catalog or which the tool has no use for; the list, and why each type
  is left off, is in `src/data/sql-functions.ts`. A qualified name (`q.name`) must be a column the
  validator can show, as below. These are layer one's rules; how far they are tested to hold, and
  how often they have been got past, is below.

  Since 1.19.0 three layers stand between a statement and what it can reach, and they protect
  different things. **Row data and the plugin's metadata tables (`kyoube_meta`) cannot be reached
  outside the caller's company, by construction of layer two (the reader role), whatever the other
  two miss.** What layer two does not protect is the database catalog (other companies' table and
  column names, their select choices as they appear in constraints, row counts and activity
  counters, role and schema names, server settings: the full list is under What remains) and,
  without the start step, the 72 functions listed below. Those are guarded twice, by two readings of
  the statement that share the lists and nothing else: layer one, a validator that reads the text
  with a parser of its own, and layer three, in which Postgres itself analyses the statement before
  it runs and the plugin judges what Postgres says it refers to. Layer one is a positive definition
  of the statements it accepts, tested by a differential comparison with Postgres over the forms
  listed below. That is not a proof, and it has been broken before. Layer three reads no text of
  the statement; it rests on the form in which Postgres 16 and 17 keep an analysed statement, which
  is internal to Postgres.

  **Layer one, the validator** (`src/data/sql-select.ts`, `sql-lexical.ts`, `sql-columns.ts`),
  decides which statements run. It reads each one with a parser of its own (pgsql-ast-parser), not
  with Postgres, and accepts only statements of forms it has rules for, rules meant to keep the two
  readings alike. Before it parses the text, the text must keep to a small set of SQL's lexical
  forms, which the parser and Postgres were tested to read alike: no comments (`--` or `/* */`), no
  dollar quoting, no `E''`, `U&''`, `U&""`, `B''`, `X''` or `N''` strings (a type name needs a space
  before its literal: `date '2024-01-01'`), no two strings Postgres would join across a line break,
  no control character but tab, line feed and carriage return, and no character outside ASCII except
  inside quoted strings; text that needs any of these goes in a `$n` parameter. Every name, quoted or
  not, must be one that the validator's parser and Postgres read as the same bytes. It is either a
  plain name of ASCII letters, digits and `_`, whose capitals both fold to lower case, or a quoted
  name of printable ASCII other than `"` and `*` with no space at either end. Either way it is at
  most 63 characters, since Postgres cuts a longer name to 63 bytes, while the parser cuts nothing,
  trims a quoted name's spaces and keeps a `""` doubled. A number must be decimal digits not followed
  directly by a letter or `_`: the parser reads `1e5` as `1 AS e5`. In the tree it refuses every
  relation but the company's tables, every call not on the list and every cast off the cast list. And
  it accepts a qualified name `q.name` only when it can show that `name` is a column of every
  relation the statement calls `q`: a company table's column as Postgres has it, a column the
  statement names for a subquery, CTE or VALUES list (an alias, a plain column reference or an alias
  column list), or a documented column of one of seven set-returning functions in FROM. Postgres
  reads any other `q.name` as the call `name(q)` (function-call notation), and no allowlist sees that
  call, so the rule lists no bad names: whatever it cannot show to be a column is refused.

  That rule is only as good as the validator's knowledge of what each relation is called, and it
  knows only what the statement writes. A table or a WITH query is called by its alias, or else by
  the name written, and Postgres calls it the same. Everything else in FROM (a function of any kind,
  a subquery, a VALUES list) must carry an alias, which is then its name to both. Until the last fix
  before release a function in FROM without an alias was taken to be called as written, and
  Postgres names such a relation itself: `from trim(' x ')` is a relation called `btrim`. With a
  subquery aliased `btrim` elsewhere in the statement, `btrim.quote_nullable` was a column of that
  subquery to the validator and the call `quote_nullable(btrim(' x '))` to Postgres. That was the
  fifth way past layer one, below. A JOIN cannot be given a name: the parser reads no such form.

  In Postgres's source a bare name is a column or a whole row, not a call (`transformColumnRef`),
  but fifteen words written without quotes are not names to it where a value is expected:
  - the date and time keywords (`current_date`, `current_time`, `current_timestamp`, `localtime`,
    `localtimestamp`);
  - `current_user`, `session_user`, `user`, `current_role`, `system_user`, `current_schema` and
    `current_catalog`;
  - `true`, `false` and `null`.

  Postgres reads each one as a value of its own where it stands without quotes in place of a
  value, and the first twelve as a FROM item too (`true`, `false` and `null` are no FROM item at
  all). After `AS` and after a dot it reads them as names: `select 1 as user` names a column, and
  `q.user` reads one. The
  validator's parser reads `current_schema` and `system_user` in FROM as table names. So a WITH
  query named `"current_schema"`, read from a bare `current_schema` in FROM, let
  `"current_schema".to_regnamespace` through as a column of that query, and Postgres ran
  `to_regnamespace(current_schema)`. That was the fourth way past layer one, below. Since then:
  - none of these words may name anything a statement declares (a WITH query, an alias, a column
    alias or a column-list entry), quoted or not;
  - a FROM item written as one of them without quotes is refused;
  - a company table or field named `current_schema`, `current_catalog` or `system_user` (the three
    of them a company can create) must be written in double quotes everywhere in the statement.
    Without quotes Postgres reads the value, not the table or the field; a statement that writes the
    word both ways is refused.

  The set is Postgres's: a test asks Postgres 16 and 17 which of its key words read as a value in FROM
  and as a bare expression, and fails if the answer differs from the validator's list. As values in
  the column list they are accepted, except `system_user`, a call to the function `system_user()`,
  which is off the list.

  The company tables' columns it checks against are read inside the reader's own transaction, as
  they stand when the statement runs. The session locks the company tables the statement names in
  `ACCESS SHARE` mode, which conflicts only with a schema change, reads their columns, validates the
  statement again against them, and runs it in the same transaction. A field added, renamed, removed
  or moved to the trash during the call therefore either waits for the call to end or is seen by that
  validation, so it does not turn a name the validator accepted into a function call: a reviewer's
  harness that renames a field during calls got the function called in 194 of 225 tries before this,
  and in 0 of 225 since, on 16 and 17.
  That costs each call one more round trip (the lock), a catalog query and a second validation. A
  schema change on a table that a running statement names waits for it to end (usually within its 5
  seconds, and for a call cut at its deadline until Postgres has ended its backend, up to 60
  seconds), and reads that queue behind that change wait with it. A call that waits more than 2
  seconds for a table being changed, or that Postgres cancels to end a deadlock with a schema change
  (after 1 second), answers `provider_unavailable`, to retry.

  The evidence for layer one comes from three tests. The attack matrix in
  `tests/integration/sql-reader.spec.ts` sends the attacks found so far through the validator alone,
  and it refuses each one. `tests/integration/sql-identifiers.spec.ts` round-trips every accepted
  form of name, and 3,000 seeded random names, through Postgres in every position, and finds the
  parser's string equal to Postgres's identifier each time. And a differential test
  (`tests/integration/sql-differential.spec.ts`) asks Postgres 16 and 17 which functions, relations,
  operators and types each statement it accepts resolves to, the type of every cast and constant
  included, and fails on anything outside the lists. It also asks what Postgres calls each FROM
  item of the statement and which columns it gives it, and fails unless the names are the
  validator's, one for one, and every column the validator holds certain is one Postgres has. Its
  corpus is hand-written statements, 3,000
  seeded lexical variations, and seeded statements of the forms that reach a function, a relation or
  a type without a call in the parser's tree:
  - qualified names after every kind of FROM item;
  - `OPERATOR(…)` and the four cast spellings;
  - SQL's special forms and whole rows;
  - quoted names in every position (padded, in another case, with `""` inside);
  - names of 62 to 65 bytes, in ASCII and multi-byte;
  - one alias at two levels;
  - CTEs named like catalog relations;
  - a cast to every type in `pg_catalog`;
  - names spelled as the fifteen value words: a WITH query, an alias, a column-list entry and a
    company table or field of that name, with a function's name after them;
  - every call of every listed function as a FROM item (over 200 spellings Postgres takes), with
    and without an alias, its name as written and as Postgres has it given to a subquery or a WITH
    query elsewhere, with a function's name after it;
  - the column names Postgres makes up: a subquery's column with no alias, a function's in FROM, a
    VALUES list's, the merged column of `JOIN … USING`, `WITH ORDINALITY`, and column lists that
    rename some of them.

  The same test also runs a keyword sweep. Every key word Postgres knows (`pg_get_keywords()`) and
  every one the parser's grammar names goes into 30 positions, bare in lower and upper case and
  quoted: where a statement declares a name, where it refers to one, and as a value, a call, a cast
  and a FROM item. That is about 100,000 statements on 17, of which the validator accepts about
  68,000, and Postgres is asked about each one accepted. Each word is also written as a function in
  FROM, and the name Postgres gives that relation is bound elsewhere in the statement as a second
  word. With each rule turned off in turn (the column rule, the name rule, the cast list, the
  value-word rule, the alias rule) it finds leaks in the forms that rule guards.

  That is evidence for the forms it covers, not a proof. Layer one is a positive definition tested
  by a differential comparison over those forms, and it has been broken five times. Five
  independent reviews of 1.19.0 before its release each found a way past it:
  - a nested comment;
  - function-call notation, with no trick at all;
  - names the parser and Postgres compare differently (a quoted name with a space at either end,
    names over 63 bytes), and the `_regclass` spelling of an array type;
  - a name spelled as one of the value words above;
  - a function in FROM that Postgres calls by another name than the one written (`trim(…)`, which
    it calls `btrim`).

  Each of the five was closed in the validator, and each was contained by layer two: with the
  validator off, none read a row of another company or of `kyoube_meta`. What they still reached is
  listed under What remains: the catalog and, without the start step, the 72 functions. Every gap
  was a place where the validator's parser and Postgres read a statement differently, or a list that
  missed a spelling. Nothing here says the fifth was the last. Every one of them was found by asking
  Postgres what a statement refers to, and that is why the catalog no longer rests on the validator
  alone: layer three, below, asks Postgres about every statement before it runs. A nested comment,
  function-call notation and a quoted name with a space at either end were in released versions
  too, where there was no layer two (below).

  **Layer two, the session** (`src/db/sql-reader.ts`), decides what a statement that runs can
  reach, whatever the validator missed. The statement runs in a session of its own, logged in as
  the company's reader role `kyoube_r_<hex>`, which has no attribute but LOGIN and is a member of
  exactly the company's role, without inheriting it. Postgres checks a change of role against the
  role that logged in, so from inside the statement the role can change only to the company's role
  or to none, and none is the reader, which holds no privilege on any company's schema or on
  `kyoube_meta`. The session pins its statement timeout, lock timeout,
  `standard_conforming_strings`, search path and role, takes the statement in the extended protocol
  (exactly one command) and is closed after the call, so no setting or advisory lock outlives it.
  Its transaction is read-only by the time the statement runs. It begins read-write, because layer
  three has Postgres analyse the statement as a temporary function first; until the switch it runs
  the plugin's own commands and that analysis, and nothing of the statement. Then
  `SET LOCAL transaction_read_only = on`, and Postgres lets no statement switch a transaction back
  once it has run a query, whatever function it calls and whoever runs it. It ends in a rollback. On
  every call it checks that its role can take exactly the company's role, inherits no role and has
  no other attribute, and refuses to run otherwise; it never falls back to the plugin's shared pool.
  At every start, before the server, the container also revokes from PUBLIC, in the Apps database
  only, 72 built-in functions a statement has no use for (`set_config`, `query_to_xml` and the other
  `*_to_xml*`, `ts_stat`, `pg_sleep`, the advisory locks, `pg_cancel_backend`,
  `pg_terminate_backend`, `pg_notify`, `pg_logical_emit_message`, the sequence and large-object
  functions; the list and why is in `docker/bootstrap/src/apps-db.ts`), with the core's superuser
  `DATABASE_URL`, since only a superuser can; the login role keeps them. The start step leaves the
  catalog's tables and views readable, as Postgres has them. `kyoube doctor`'s **apps sql
  isolation** line fails while any of them is PUBLIC's there, while a company role can log in or
  belongs to a role, while a reader holds more than its own company's role, or while either has a
  privilege on another company's schema or on `kyoube_meta`. The evidence for layer two comes from
  three places. The same matrix sends each of its attacks straight into a reader session, with the
  validator off and without the start step, on Postgres 16 and 17, and Postgres refuses each one.
  Four adversarial reviews on both held it, the last three with statements carried past layer one by
  the gaps above. And what it rests on is Postgres's own role and privilege checks, which do not
  depend on reading the statement.

  **Layer three, Postgres's own reading** (`src/db/sql-probe.ts`, `src/data/sql-judge.ts`,
  `sql-node-text.ts`, `sql-wrapper.ts`), decides a second time which statements run, from what
  Postgres says a statement refers to and not from its text. In the statement's own transaction,
  after its tables are locked and the validator has accepted it, Postgres first prepares the
  statement on its own, which gives the type of each `$n` and shows the text to be one whole
  statement. Then Postgres analyses it, inside the tool's own wrapper exactly as it will run, as the
  body of a temporary function written `BEGIN ATOMIC`: it resolves every name, chooses every
  function, operator and coercion, and stores the result, without planning or running any of it.
  The plugin reads the stored tree, rolls the function back, and judges the tree. Only then does
  the statement run, in the same transaction, with the same parameter types handed to Postgres
  outright: the same text and types, under the same search path and role, with the tables locked
  throughout.

  The judge's rule is positive, like the validator's, and nothing is skipped:
  - **Nodes.** Every node of the tree must be one the judge accepts, with a rule for every field
    Postgres writes for it. A construct it has no rule for refuses the statement: XML and SQL/JSON
    syntax, table functions, `TABLESAMPLE`, `GROUPING SETS`, a locking clause, a field of a row
    value, and anything a later Postgres adds.
  - **Statements.** Every query level must be a plain `SELECT`: no write, no utility statement, no
    WITH query that writes.
  - **Relations.** Every relation must be one of the company's tables that this transaction locked.
  - **Functions.** Every function, aggregate and window function must be a built-in on the
    validator's own list (the same list, imported, not a copy), or one of five that SQL syntax calls
    (`timezone` for `AT TIME ZONE`, `btrim`, `like_escape`, `similar_to_escape`, `overlaps`). Where
    Postgres inserted a coercion, its function must be a built-in cast function.
  - **Operators and collations.** Each must be a built-in of `pg_catalog`, and an operator's
    function must be the one the catalog gives it.
  - **Types.** Every type must be on the cast list, or `name` (what `current_user` returns) or
    `record` (a row), or an array of one of those, or the row type of a locked company table. A
    cast's target must be on the cast list itself. So must a constant's type, or it must be one of
    three more whose input function reads only the constant's text: `name`, `jsonpath` (the path in
    `meta @@ '$.a == 1'`, which reads only the value it is applied to) and `unknown`. Postgres runs
    a type's input function on a constant's text while it analyses the statement.
  - **Literals nothing gives a type.** A bare `NULL` or string stays of the type `unknown` where a
    function takes any type (`concat(x, null)`, `jsonb_build_object('k', null)`), in a `ROW`, under
    `IS NULL` and as an aggregate's argument (`count(null)`). `unknown` is accepted in exactly two
    places: as a constant's own type, and in the list of an aggregate's argument types. A column,
    a parameter or a function's result of that type is refused. An `unknown` holds its text and
    nothing else, the catalog has no cast from it, and what turns one into another type is either
    Postgres while it analyses (which leaves a constant of that type, judged as one) or a
    conversion written into the tree, whose target must be on the cast list.
  - **The wrapper.** The tree is the tool's wrapper (the row cap) and, inside it, the statement.
    The judge knows which is which by position, not by anything the statement says, and inside the
    statement nothing may refer to a query level above the statement's own top.

  "Built-in" means an object of `pg_catalog` that initdb made: one whose OID is below 16384, which
  Postgres gives to nothing made later. The judge relies on no OID's value (those from 12000 up
  differ between builds and clusters): it asks the server's catalog, in the statement's own
  transaction, what schema and name each OID in the tree has, and holds the name to the lists.
  Replacing or dropping an object initdb made takes a superuser; no role of the plugin and no
  statement can. A function someone made by hand in a company's schema is refused, under an
  allowed name too.

  How large a statement may be is bounded four times, since Postgres's analysed form of a chain of
  joins grows with the square of its length (650 tables joined, 16 kB of text, were half a
  gigabyte, which the plugin read whole until a review of 1.19.0 before its release), and Postgres
  copies the left of `BETWEEN` and of `IN` before it analyses it, so nesting them doubles what it
  builds at every level, where nothing can stop it: its statement timeout is checked only once the
  tree is built (`BETWEEN` nested 22 deep, 593 characters that every release and the third round of
  fixes admitted, held a backend for 10.5 seconds and 8.9 to 9.7 GB, past the call's deadline). The
  validator refuses a statement with more than 50 FROM items, or whose joins and select lists spread
  over more than 6,000 columns, or whose *expanded size*, an upper bound on what Postgres builds to
  analyse it counted with every operand at the number of times Postgres builds it, is over 1.5 MB;
  the plugin reads Postgres's tree only within 1 MB, having asked for its size first; and Postgres
  has one second for each step of the analysis, which limits what it does once the tree is built
  (storing it, writing its log), not the building. A statement over any of them is answered
  `invalid`, saying what to reduce
  ([`docs/operations.md`](docs/operations.md#how-large-a-statement-may-be)). The count of columns
  missed three forms at first (a recursive WITH query, `a.*` of an outer level, `a.*` inside an
  expression), which a second review got 16 to 88 MB of stored tree through, then two more (`a.*` in
  a subquery in FROM that is not LATERAL, and `values (a.*)`), 73 to 93 MB, and the expanded size was
  missing until a fourth review. The copies were measured for every operand of every form of
  expression the validator admits, on 16 and 17 (the left of `BETWEEN` twice, of `IN` once per item,
  every other once), and a test holds the validator's list of forms to that measurement, so a form
  added without one fails it. As properties on 16 and 17: of 1,920 statements of 40 forms that make
  Postgres write columns out or copy operands, 1,090 are admitted; of 3,000 generated at random
  over Postgres's scoping rules, half with expressions drawn from the admitted forms and nested in
  their own copied operands at random depth, 1,697; and of 3,000 more that also compose windows,
  `FILTER`, aggregate `ORDER BY`, `GROUP BY`, `HAVING`, `ORDER BY`, `DISTINCT ON`, `OFFSET` and
  computed columns of subqueries and WITH queries named several times, 2,045. For none did Postgres
  store more than 79 per cent of the expanded size, and the largest tree is 1.03 MB, the most write-ahead
  log 0.35 MB, the longest analysis 25 ms and the most a backend grew in it 4.8 MB.
  Because a count was wrong four times, what it costs when it is wrong is bounded on its own: every
  check is reserved before it runs what its expanded size allows and charged after to its company
  what it made Postgres write, a company has one check at a time, and a company whose charges and
  reservations come to 16 MB in a minute is answered busy until the minute frees. With what the
  validator admits, that holds a company to 16 MB of log in any minute, and N companies to N times
  that; a statement it counted short adds one check's worth, about 13.5 MB, at most. A review's
  flood wrote 235 MB in 10 seconds before the budget; it writes 14.7 MB now
  ([`docs/operations.md`](docs/operations.md#what-one-companys-checks-may-write)).

  Postgres then plans the statement, and planning, like the building of the analysed tree, is not
  stopped by the statement's timeout, a cancel or `pg_terminate_backend`. The planner copies too: it
  pulls a subquery in FROM or a WITH query named once up into the level above, copying a computed
  column wherever that level names it (836 characters of subqueries nested 20 deep, each naming its
  column twice, took 15 to 19 seconds and 8.5 to 9.0 GB on 16 and 17 at Postgres's defaults, most
  of it in the JIT compiler, which the reader now turns off; a fifth review found it); it copies a level's conditions into every subquery and `UNION ALL` branch below it; it
  works out calls of constants and keeps each value until it is done (`length(''::char(10485760))`
  200 times, 7 kB of text, took a backend to 1.98 GB); and it tries the statement's joins in many
  orders. Since 1.19.0's last fixes the expanded size counts every subquery and WITH query as pulled
  up, each condition once for every copy, and each constant at the size its function or type makes
  from the arguments written (a test holds every function on the lists to a rule, and checks on 16
  and 17 that Postgres makes no larger value); the validator refuses a chain of equalities over 8
  tables, subqueries and WITH queries and more than 300 columns compared for equality between them;
  and the reader plans with merge joins off and the genetic join search from 8 items at its lowest
  effort. Every place the planner was found to copy or grow a statement was measured on 16 and 17
  (`tests/integration/sql-planner-measured.spec.ts`): where the validator admits a form, Postgres
  planned it in 104 ms and 12 MB at most, and in the sweeps above every admitted statement planned in 27 ms and 26 MB at most.

  Because every review found a construct the count had missed, the database service also caps each
  Postgres process at 2 GiB of private memory (`ulimits: data:` in `docker-compose.yml`). A statement
  past it fails with `out of memory` and ends its own transaction, and the call is answered `invalid`,
  as too large; the server and the other sessions carry on. Measured on 16 and 17 with the four
  statements above sent past the count: at 1 GiB each ended that way; at 2 GiB the 21-deep
  subqueries and `BETWEEN` nested 22 deep end that way in 1.6 to 3.1 seconds, while the 20-deep
  subqueries, with the JIT compiler off as the reader runs every statement, and the 200 constants
  fit under the cap and finish in 1.7 to 2.5 seconds. The cap is 2 GiB and not 1 because the
  core's company import writes a text value of up to about 537 MB into one row: Postgres needs
  about four times a value to write it and six to restore it, so at 1 GiB it wrote such a value up
  to 250 MB and restored it up to 170 MB, at 2 GiB up to 530 MB and 350 MB
  ([`docs/operations.md`](docs/operations.md#resource-limits)). It bounds
  memory, not time: the backend of a statement the count missed may plan for longer than its call,
  and the plugin keeps that call's session slot, and its company's turn, until the backend has
  ended, 60 seconds at most ([`docs/operations.md`](docs/operations.md#how-long-a-call-waits-for-a-session)).

  And the statement's text is bounded before the validator parses it (2,500 words and symbols, 1,000
  items in one list, and three more counts), and the validator (the parse, its rules and the count
  of the statement's shape) runs in a thread of its own with a time and a memory limit: the parser
  is not linear, and what it does with a statement must not be able to stop the process that serves
  every company. A statement that runs into either limit is refused as `invalid`.

  What it rests on. Postgres's analysis is read in the form Postgres stores it in
  (`pg_proc.prosqlbody`, the output of its `nodeToString`). That form is internal to Postgres and
  differs between major versions. The plugin reads it as Postgres reads it back: by Postgres's own
  token rule, node by node against the fields that version writes, in order. The field lists are
  generated from Postgres's source for 16 and 17 and checked against trees from real servers. A
  node or a field the reader does not know, a value in another form, or text left over refuses the
  statement; a name a statement chose is one token to it, whatever the name says. On a server of
  any other major version every call is refused (`disabled`), with no fallback to the validator
  alone and no setting to turn the check off. The check needs what Postgres gives every role by
  default, the right to create temporary objects in the Apps database and to use the language
  `sql`; `kyoube doctor`'s line fails where either is missing or the version is not known. Nothing
  of the check is ever committed: the function is rolled back before the statement runs.

  What it is tested to do, on Postgres 16 and 17:
  - **The reviews' attacks, with the validator switched off** (a seam only tests reach). Of the 65
    rows of the attack matrix, 62 reach something off the lists, and each is refused before it
    runs: 56 by the judge and 6 by Postgres when it analyses them. The other three reach only
    listed functions, and run (`tests/integration/sql-judge-probe.spec.ts`).
  - **The differential test's corpus, forms and keyword sweep, with the validator off.** Every
    statement goes to Postgres and to the judge as it was written: 109,644 statements on 16 and
    113,768 on 17, of which 5,927 and 6,210 reach something off the lists by the differential
    test's own reading of Postgres's tree when nothing checks them. The judge accepts none of
    those. And every tree Postgres stored for any of them, over 80,000 a version, held only nodes
    and fields the reader knows.
  - **A second reckoning that does not read that tree.** The differential test's reading and the
    judge both start from the text Postgres stores, so a fault in understanding it could be shared.
    For every statement the judge accepts, under any checker or none (75,419 statements on 16 and
    78,491 on 17), Postgres is therefore asked three other ways
    (`tests/integration/sql-observed.ts`): which relations it
    locked to plan the statement, which gives every table, view and catalog the statement reads
    by name or through a view; which objects its own dependency record lists for the statement,
    which gives every function, operator, type and collation that initdb did not pin, by OID; and
    which function names its plan prints. None of the three found anything off the lists in a
    statement the judge accepted. What they cannot see: a call the planner removes (an immutable
    function of constants only, a cast's function), and a constant of an OID alias type; the first
    reckoning sees those. And where a function is put on the product's list by mistake in a test,
    the first reckoning, which reads the same list, lets it be, and the second sees it.
  - **The same, with the validator on.** Over the statements the validator accepts in that corpus,
    in those forms and in the keyword sweep, the 15 report statements and the 102 statements it
    accepts of those that exercise each construct, the judge refuses one kind, below, and no
    other. That is a statement about those sets, not about every statement the validator accepts:
    where the two disagree on one outside them, the statement is refused and the plugin logs it,
    and it does not run.
  - **Planted faults.** A review planted 35 faults in the judge, the probe and the reader (a rule
    dropped, a field unjudged, a failure of the check that lets the statement run). Each makes a
    test fail.
  - **The reader, without a database.** Trees recorded from 16.15 and 17.11 are judged as recorded,
    and again after being changed by hand into what a later Postgres, a damaged text or a statement
    reaching outside itself would hold.
  - **Nothing left behind.** After 1,000 calls that were answered, refused, failed, timed out and
    cut off there is no function, session, lock or prepared transaction.

  One kind of statement the validator accepts and the judge refuses: the system columns `ctid`,
  `xmin`, `xmax`, `cmin`, `cmax` and `tableoid`. They are values of the types `tid`, `xid`, `cid`
  and `oid`, which are off the cast list for a reason (transaction ids count every company's
  writes; `tableoid` is a catalog identifier), and the validator never looked at a bare column's
  type. That gap the judge found. A review before the release found a second kind that the judge
  refused and should not have: a bare `NULL` or string where Postgres leaves it untyped
  (`concat(x, null)`), and a path constant (`meta @@ '$.a == 1'`). Those were the judge's own rule
  being too narrow, not a gap in the validator; the rule is as above now, and the test sets, which
  held no such statement, hold them.

  What it costs is in [`docs/operations.md`](docs/operations.md#read-only-sqls-check-of-every-statement):
  a few milliseconds a call, two transaction ids, and catalog rows written and rolled back that
  autovacuum clears. One cost is of a different kind: the check hands each statement to Postgres
  as the body of a `CREATE FUNCTION`, so a Postgres set to log data definition statements
  (`log_statement = ddl` or `mod`) writes every statement's text into its log, strings included,
  where a SELECT was not logged before. Values passed as `$n` parameters are not in it.

  **Before 1.19.0 this section said that a validator gap could not reach another company's data,
  and that was wrong; and the validator let statements through with no trick at all.** In every
  release from 1.0.0 to 1.18.2, the statement ran on the plugin's shared pool as the login role
  `kyoube`, under `SET LOCAL ROLE`. The validator was the only boundary: a statement it accepted
  could do, at worst, anything `kyoube` can do in the Apps database. The ways known reached most of
  it:
  - read every company's tables and all of `kyoube_meta`, by switching with `set_config('role', …)`
    to any company's role, or with `none` to `kyoube` itself;
  - through a comment, also change, add and drop them, with no audit row;
  - read the catalog, everything listed under What remains;
  - wait out the statement timeout, send a `NOTIFY`, write a WAL message and end the plugin's own
    database connections;
  - leave an advisory lock, a role or a setting on the plugin's pooled connection after the call.

  Three ways past the validator are known, as examples; there may have been others:
  - *Function-call notation*, with no trick at all. The validator took every `q.name` for a column,
    so its function allowlist never applied to it, and a statement it accepted as written could
    call any function that takes one argument. One of them, `ts_stat`, runs the SQL text it is
    given, which the validator never saw, and that SQL could switch roles as above
    (`tests/integration/sql-reader.spec.ts` runs it as those releases did).
  - *A nested block comment.* The validator's parser (pgsql-ast-parser) and Postgres read one
    differently, so text the validator took for a string ran as SQL. It could switch roles the same
    way; and without parameters the statement went in the simple protocol, so a hidden `COMMIT`
    ended the read-only transaction and what followed ran outside it.
  - *A quoted name with a space at either end*, which the parser trims and Postgres keeps. The
    validators of 1.0.0 and 1.18.2 accept `with " pg_class" as (select 1 as x) select relname from
    pg_class`: they took the bare `pg_class` for the CTE, and Postgres reads its own `pg_class`. That
    way reads any catalog relation open to the company's role (`pg_class`, `pg_attribute`,
    `pg_constraint`, `pg_roles`, `pg_settings`, `pg_stat_all_tables`, `pg_stat_activity` and others),
    but no company's rows.

  Either of the first two let anyone allowed to read one company's data through the tool read every
  company's tables and all of `kyoube_meta`, and through a comment also change and drop them; the
  [1.19.0 changelog](CHANGELOG.md#1190---2026-12-05) says what that covers. The core's database
  stayed out of reach.

  What remains. Layer two leaves the catalog to the other two, since Postgres lets every role read
  most of its catalog. To reach it, one statement would have to get past both: through a gap in the
  validator's reading of the text, and through a gap in the judge's rules or in its reading of
  Postgres's tree. A statement that did would keep to its company's rows, and could still read:
  - which companies exist: their ids are in the role names `kyoube_c_<hex>` and `kyoube_r_<hex>`
    and the schema names `c_<hex>`;
  - every company's table and column names and types, indexes and constraints, with the choices of a
    select field in clear (its CHECK constraint lists them);
  - each table's estimated row count and size, and its activity counters (rows inserted, updated and
    deleted, scans, the last vacuum and analyze), `kyoube_meta`'s tables included;
  - the names of `kyoube_meta`'s tables and sequences;
  - every role's name and attributes, and the names of the cluster's databases;
  - other database sessions' user and application names, though not their statements;
  - the server's settings that Postgres shows every role, and its version.

  It could not read a row of another company or of `kyoube_meta`.

  What a statement that keeps to every list still learns, and what layer three does not cover:
  - **What the allowed functions and operators give.** The session's own names: the reader's and
    the company role's (`session_user`, `current_user`), the schema's and the database's
    (`current_schema`, `current_catalog`), all of them the caller's own company's. The clock, and
    random numbers. And one built-in operator, `text @@ text`, a text search match under the
    server's default text search configuration, so its answers depend on that setting.
  - **Time.** A statement may use CPU and temporary disk within its 5 seconds, and memory up to the
    database's cap of 2 GiB a process, and can tell how long its own work took. Before it runs,
    Postgres analyses it in two steps, each with a statement timeout of a second, which Postgres
    checks only once it has built the tree, and plans it, which no timeout interrupts; both are
    bounded by the validator's counts (25 ms and 4.8 MB at most for the analysis of a statement it
    accepts; for its planning, 104 ms at most where the validator admits a form of the planner's
    families and 26 MB at most in the sweeps, both measured with `EXPLAIN`, which does not start the
    executor). Once it runs, nothing but the cap bounds its memory: `work_mem` limits sorts and
    hashes, not `repeat` or `string_agg` ([known limits](#read-only-sql-known-limits)). The
    plugin's own process, which serves every company from one event loop, is kept from other
    calls by one statement for 3.8 ms at most while it reads the statement (single passes over
    its text, at most 2.1 ms on 20,000 characters) and up to 41 to 46 ms while it checks Postgres's
    tree (trees of about 1 MB in a review's runs; 17 to 19 ms in the fourth round's),
    as measured over a sweep that nests every construct that can nest to past the bounds; tests
    hold each to 50 ms. That rests on two things besides the bounds on a statement's text and
    shape: the validator, whose parser is not linear and reads some inputs two ways, runs whole in
    a thread of its own that is ended after one second or 96 MB; and Postgres's tree is read only
    within 1 MB. Until 1.19.0's last fixes neither held, in any release: one accepted statement of
    1.7 kB kept every company's calls waiting for 13 seconds, and before the third round of fixes
    the count of a statement's shape, on the event loop, could be kept 121 seconds by nesting. A
    company that sends statements the validator cannot read is kept to one of its two threads for
    a minute: with one to four such companies, another company's calls took 1 ms at the median and
    1.15 s at most, none answered busy. A company's very first call as several such companies
    begin can still wait behind their first statements.
  - **The form Postgres keeps a statement in.** Layer three reads it for 16 and 17. Postgres does
    not change it within a major version (stored views and rules are in it), and the reader refuses
    what it does not know; but it is no published interface, and a new major version needs a new
    inventory before read-only SQL runs on it ([`docs/upgrading.md`](docs/upgrading.md#a-new-postgres-major-version)).
  - **What still rests on the validator alone: whether a name exists.** Analysing a statement is
    not inert. Postgres resolves every name in it, and runs a type's input function on a
    constant's text; for the OID alias types (`regclass`, `regrole` and the rest) that is a catalog
    lookup. The validator refuses every name off its lists, and every cast off its cast list,
    before Postgres sees the statement, so through the tool no such name reaches Postgres. Past a
    gap in the validator, the judge still refuses the statement before it runs, but Postgres has
    looked the names up by then, and the answer can tell which exist:
    - a relation or a schema: no. Another company's table, a catalog, and a schema or a table that
      is not there all get the same answer, whether Postgres refused the name or the judge did;
    - a function, a type, an operator or a collation: yes. One that exists and is off the lists is
      refused by the judge, by name; one that does not exist is Postgres's own "does not exist".
      Those of `pg_catalog` are the same in every Postgres. What it tells beyond that is whether
      someone made one by hand in a schema the company's role can use;
    - a constant of an OID alias type: yes, for any kind of object the type names (a role, a
      schema, a table), one answer, exists or not, per call.
    No row, no column name and no value comes back either way.
  - **Functions made by hand.** The plugin makes no function, operator or type in a company's
    schema, and a statement that resolves to one is refused. If someone with the login role or a
    superuser made one between a statement's analysis and its run, a few milliseconds apart, the
    run could resolve to it; no caller of the tool can.

  Without the start step (an instance whose `DATABASE_URL` is not a superuser's; doctor fails then),
  a statement past both readings would also reach those 72 functions, as the reader or the
  company's role. It could wait
  out the 5-second statement timeout, take advisory locks the plugin's own provisioning waits on
  (released when the call ends), send a `NOTIFY`, write a WAL message, and cancel or end another
  `sql_select` session of the same company. Any statement may use CPU and temporary disk within its
  5 seconds and up to 2 GiB of memory a process, and `sql_select` holds at most 4 sessions at a time
  per server, at most 3 of them for one company, counting a call past its deadline until Postgres has
  ended its backend (60 seconds at most), and 8 per company at the database
  ([`docs/operations.md`](docs/operations.md#read-only-sqls-database-sessions)).

  Every reader's password is derived from one secret, `KYOUBE_DB_PASSWORD`, which is also the login
  role's password. Whoever holds it can log in as `kyoube`, which reaches every company, and can
  derive any reader's password, whose login can take that company's role outside a read-only
  transaction. The database is reachable only on the compose network unless you publish it. After a
  rotation ([`docs/operations.md`](docs/operations.md#rotating-the-apps-database-password)) the next
  start removes every reader's password, so none derived from the old value still logs in, and each
  company's reader gets its new one at its next `sql_select`. Introspection goes through
  `data_list_tables` / `data_describe_table`.

  Operators: `OPERATOR(schema.op)` parses as an operator rather than a function call, so the
  validator's schema-prefix rule does not reach it. The judge does: an operator must be a built-in
  of `pg_catalog`, so the reachable set is Postgres' own built-in operators over values of the
  allowed types (428 of them on 16 and 17; `tests/integration/sql-judge-types.spec.ts` derives the
  set from the catalog, and that none returns a type off the lists). The lists are the security
  boundary for what SQL may reach; requesting an addition to one is a code change and review, not a
  runtime setting.

  What read-only SQL still allows, as measured, is listed under
  [Read-only SQL: known limits](#read-only-sql-known-limits).
- **Row and statement caps.** A call may target at most 500 row ids and bind at most 5,000 parameter
  values (one per column per row, plus two); both are enforced on every statement the records service
  assembles (`insert`, `update`, `delete`, `query`, `count`).
- **Audit.** Every schema and row mutation, every agent-grant and data-settings change, and every app
  lifecycle change (create, publish, rollback, archive) writes one row to `kyoube_meta.audit` **inside
  the same transaction as the change itself** — a change is never committed unrecorded, and an audit
  row is never left behind for a change that rolled back. Audit rows record the actor, the operation,
  and identifying metadata (table/field/app names, affected ids or counts) — **never row contents**.
  Postgres error `detail` (which can carry the offending value) is scrubbed before a mapped error
  reaches any caller-visible surface or the activity log; the raw driver error is kept only in the
  operator log, for diagnosis.
- **Soft deletes.** Dropped tables and removed fields are recoverable for 30 days unless the company
  has enabled hard deletes.
- **Company-role cache.** KyoubeAI caches each company's membership list from the core for 30 seconds
  (the terminal keeps its own cache of the same shape — see [Terminal](#terminal) for which of its
  actions bypass it).
  Schema changes (creating, altering, renaming or dropping tables and fields, and creating indexes),
  data-access administration (agent grants and company data settings), and publishing, rolling back or
  archiving an app all re-read the caller's role from the core first, so removing or demoting a member
  takes those away immediately. Reads and row writes take the cached answer: for up to 30 seconds after
  a member is removed or demoted, an in-flight session of theirs may still read, insert, update or
  delete rows at their previous level. Nothing they do in that window is unaudited — every mutation is
  recorded in `kyoube_meta.audit` with their identity — and the window closes on its own. Revoking a
  company's data access entirely (rather than one member's) takes effect at once.

### Oversized requests

The core accepts a body of up to 1 MB on the plugins' API routes, and up to 10 MB on the ones the Data
and Apps pages and the tool calls use: enough for half a million list entries, or five million. zod,
which checks the parameters, keeps a problem for each entry that is wrong, and before 4.6.6 it did so
even for a list whose maximum was 500 (GHSA-mrhx-c7xc-m3w5). On 1.24.0 one 1 MB request took the apps
plugin's worker to 0.8 GB, and one of 10 MB to 5.3 GB with no answer. The worker is shared by every
company, so a member or an agent could slow or stop the data tools and apps for everyone; the check
alone ran out of memory with a 2 GB heap.

Since 1.24.1 a list or a named set with more entries than its limit is refused by its size, as one
problem, before its entries are looked at: lists by zod 4.6.6 or later, named sets by `boundedRecord`
(`plugins/kyoube-apps/src/bounded-record.ts`). A test fails for a list or set in a plugin's checks that
states no limit (`plugins/kyoube-apps/tests/unit/bounded-input.spec.ts`), `scripts/check-pins.sh` for an
older zod in the lockfile, which `scripts/bump-core.sh` runs too, and `scripts/smoke.sh` for one in the
image.

What remains: a value KyoubeAI stores as it is (a JSON field, a page's source) is held in memory at the
size it was sent. Parameters a check doesn't know are refused as one problem that names each of them, so
the answer to a very large request of that kind is large too. The coding agents' own bridges in the core
image carry older zod copies, which check only messages from the agent on the same machine.

### Read-only SQL: known limits

What read-only SQL still allows, as measured on Postgres 16.15 and 17.11 with the database's cap at
2 GiB a process (`docker-compose.yml`), and what was not measured:

1. **One short statement can make a backend hold about 1 GB while it runs.**
   `select length(repeat('x', g)) from generate_series(1000000000, 1000000000) g` (76 bytes) is
   admitted and held one backend of `sql_select` at 977 MB for 2.3 to 2.9 seconds; one company
   sending three at a time held 3.3 GB in the database container. `work_mem` does not bound it:
   `repeat`, `lpad`, `array_agg` and `string_agg` do not follow it. What bounds it is the cap of
   2 GiB a process, 4 sessions in all and 3 a company (6 and 8 GiB at most), and the statement's
   5 seconds. A statement that makes one more copy of such a value (`upper(repeat('x', g))`) fails
   at the cap with `out of memory` and is answered `invalid`, as too large.
2. **The count before Postgres is not complete, and the cap is what covers the next construct it
   misses.** A statement that makes Postgres plan or start executing for longer than its call can
   hold its backend past the call's deadline, until Postgres next checks for a cancel; the plugin
   keeps the call's session slot and its company's turn until the backend has ended, up to 60
   seconds, and charges the company for that time at 32 MB a second. With the count switched off,
   the pull-up statements of 836 and 880 bytes (subqueries nested 20 and 21 deep, each naming its
   column twice) took one backend to 8.4 GB in 21 seconds (20 deep) and 15.9 GB (21 deep) uncapped,
   at Postgres's defaults. At the 2 GiB cap the 21-deep one ends with `out of memory` in 1.6 to 1.7
   seconds; the 20-deep one, with the JIT compiler off as the reader runs every statement, plans
   and runs within the cap in 1.7 to 1.8 seconds. A bound of 2 GiB a process, 3 backends a company
   and 4 in all (6 and 8 GiB at most) follows from the cap.
3. **A backend still at work 60 seconds after its call was cut is no longer waited for**, and its
   slot is given back. It is then held only by the cap (2 GiB) and by the reader role's
   `CONNECTION LIMIT` of 8 per company. The 60-second give-up was tested by shortening the time,
   with refused, silent and blackholed watch connections each returning at the limit; the real 60
   seconds was not run. A cut call's tables stay locked (`ACCESS SHARE`) until its backend has
   ended, so a schema change can wait longer than the statement's 5 seconds, up to 60 seconds.
4. **Every statement that reaches the cap writes about 121 lines and 12 kB to the database's log**,
   a dump of its memory with the statement's text.
5. **The cap applies to every Postgres process, the operator's tools included.** `backup.sh` and
   `restore.sh` run `pg_dump`, `pg_dumpall`, `pg_restore` and `psql` in the `db` container. Day-to-day
   work at Postgres's defaults stayed below 70 MB a process: dump and restore of a 700 MB database
   of 2,500 tables, index builds, vacuum, and sorts and hashes of 4 million rows at the default
   `work_mem`. What grows is a single value: Postgres needs about four times a value to write it
   as a parameter, about 2.7 times to dump it and about six times to restore it. At 2 GiB a value
   of 530 MB is written and one of 536 MB is not; the 536.87 MB a company import can bring at most
   is dumped; a value of 350 MB is restored and one of 370 MB is not. So a value from about
   350 to 530 MB, such as a task document a company import brought, is backed up but cannot be restored
   by `restore.sh` until the cap is raised in `docker-compose.override.yml`, which lifts all of
   this. A `work_mem` or `maintenance_work_mem` set near the cap would meet it too.
6. **The count refuses what it cannot bound, and some ordinary statements with it:** more than 8
   tables, subqueries or WITH queries in one chain of equalities (a 9-table join on one key, even
   with LEFT JOINs), more than 300 columns compared for equality between items, an expanded size
   over 1.5 MB (`BETWEEN`, `IN` and subquery names nested more than about 10 deep), and constants
   that would fold to more than 1.5 MB (`char(n)`, `repeat`, `lpad`, `format` widths).
7. **The bounds on analysis and planning (about 100 MB a backend, 0.5 seconds) were measured with
   `EXPLAIN`, which does not start the executor.** Starting it can cost far more than planning: the
   20-deep pull-up planned in 918 MB and ran in 8.4 GB uncapped with the JIT compiler on. Near-bound
   statements run through the plugin held at most 33 MB. A form whose executor start costs far
   more than its planning would not be seen by the sweeps; the cap would stop it at 2 GiB.
8. **Parallel workers are separate processes under the same per-process cap.** The "6 GiB for one
   company, 8 GiB in all" figure counts one process a session and was not measured with parallel
   plans on tables large enough to use them.
9. **`jit` is set off for the reader's transaction.** With it on, the 20-deep pull-up ended its own
   session with `FATAL: out of memory` inside the JIT compiler at 2 GiB (no restart). Whether the
   core's own queries use JIT under the cap, and how much memory it takes, was not measured.
10. **One admitted statement can make the Apps plugin's process receive and hold several GB, and
    can end it.** `sql_select` answers at most 1,000 rows but does not bound their size: the plugin
    receives and holds every row before it answers, in the one process that serves every company on
    the instance. Through the agent tool, within the statement's 5 seconds, `select body from notes`
    (22 bytes), over a company's own 1,000 rows of 4 MB of text that compresses, had that process
    receive 3.3 GB (16, cut at 5 seconds) and 3.8 GB (17), its heap at up to 3,840 MiB of the
    4,144 MiB V8 gave it on a large server. With no stored data,
    `select repeat('x', 4000000 + g) as s from generate_series(1, 1000) as g` (71 bytes) brought 1.8
    to 2.4 GB. One value is bounded by the database's cap: 500 MB is answered, and 540 MB or more
    ends with `out of memory` and is answered `invalid`. An answer whose JSON would pass about
    512 MiB, V8's longest string, is not sent: the call answers `internal error` after its rows were
    held. Three such statements from one company, or four from two, held 2.4 to 3.8 GiB of heap at
    once, held the process's event loop, and so every company's calls, for up to 4.7 seconds, and
    ran some calls past their 9 seconds (`provider_unavailable`); one was answered after 13.4
    seconds. V8 sizes the heap from the server's memory, up to about 4 GiB: with a 2 GiB heap, one
    such statement ended the process with `JavaScript heap out of memory`, and with it every
    company's calls in flight. What bounds it is the 1,000 rows, the statement's 5 seconds, 4
    sessions in all and 3 a company, and the database's cap on one value. Earlier releases did not
    bound the answer's size either; a cap on its bytes is planned for a later release. Not measured:
    the REST route's 25 seconds, servers with less memory, and what the core does when the process
    ends.

## Groups

User groups (`docs/groups.md`) restrict which people may open which apps, give work to which agents,
and what data level they hold. Group tables are in `kyoube_meta` (`groups`, `group_members`,
`group_agents`, `group_apps`).

- **Apps.** An app in a group is hidden from the gallery and refused (`forbidden`) on get, runtime,
  runtime data, decide and preview for anyone outside its groups. The check is in `AppService`, reads
  the tables on every call (no cache) and so does not depend on the browser. Restricting an app
  hides and refuses the app only: its tables stay reachable on the Data page and through any other
  app that declares them, at the person's own data level.
- **Data levels.** `DataService.levelFor` takes the highest level among a person's groups that set
  one, otherwise the role mapping. A viewer stays at `read` whatever their groups say: the core
  refuses every non-GET request from a viewer ("Viewer access is read-only"), so groups can lower an
  operator but never raise a viewer. A group level is never below `read`: the Data page's UI reads
  build their actor from a client-supplied id (see [Data](#data)) and are safe only because `read` is
  the floor. A group level cannot reveal anything a member could not already read.
- **Owners and admins** are exempt from all of it and always `schema`.
- **Managing groups, and data-access administration.** Only owners and admins, with the caller's
  role re-read from the core on every mutation. Agent grants, data settings and typed-decision
  settings stay with owners and admins by role: a group's `schema` level never grants them. The
  settings page reads groups through host-authenticated actions, never the client-supplied id path,
  so a client-supplied id cannot reveal who is in a group.
- **Audit.** Every group mutation writes one `kyoube_meta.audit` row in the same transaction,
  recording ids and never people's names.
- **Licence.** Any valid key unlocks creating and changing groups. Enforcement never depends on the
  licence: an expired or removed key leaves existing groups in force, and deleting a group is always
  allowed.
- **Agents.** Enforcement uses the core's own checks. `kyoube.agent-rules` marks listed agents
  protected and scopes people's `tasks:assign` grants, once a minute, so a change takes up to a
  minute to apply. A grant someone scoped by hand is left alone and reported, and one changed after
  KyoubeAI wrote it stays as they set it (unless it equals the person's original role default or
  KyoubeAI's last write). An agent whose authorization policy has keys KyoubeAI does not change cannot
  be protected and is reported as skipped. The core already refuses everyone assignment to an agent
  with such a policy, but the chat check below covers protected agents only and does not cover it.
  If the agent-access list cannot be read or is malformed, the company's group step is skipped and
  reported, never applied as "no groups".
  While the watcher is not running, agent restrictions stop updating; `kyoube doctor` warns.
  Accepted residual: from core 2026.1012.0 an agent's email inbox (AgentMail) works without the
  experimental Chat connectors setting, and the core creates a task assigned to that agent for every
  new email thread with no assignment check. A restricted agent with an inbox therefore takes work
  from anyone who can email it. Only someone with `tools:manage_connections` can set up an inbox:
  owners and admins, and since 1.21.0 an operator only where an owner has given it to them
  ([Who sets up agents](#who-sets-up-agents)).
  Accepted residual: groups limit who may give an agent work, not who may change it. Whoever may set
  up agents (owners and admins, and an operator an owner has given `agents:configure`,
  `agents:create` or `tools:manage_connections`) can change the settings, instructions and command of
  an agent in a group they are not in, or connect an account to it, and setting an agent's command
  reaches the whole instance ([Who can run an agent's tools](#who-can-run-an-agents-tools)). Since
  1.20.2 an operator cannot create an agent's API key, whatever permissions they hold. An operator
  can still set a workspace's commands, which run on the server, and give an agent work that asks it
  to run commands ([Who sets up agents](#who-sets-up-agents)); make anyone you do not trust that far
  a viewer (docs/groups.md, "Operators").
- **Sync routes: the kyoube CLI, or owners and admins.** A plugin route declared `auth: "board"` is
  not limited to instance admins: the core's board check only asks whether the caller is a signed-in
  person rather than an agent, so every company member passes it. "Board-only" therefore means "no
  agents". The routes that read or change who may use which agent, or which agents may ask which,
  check more: `kyoube.apps` `POST /groups/agent-access` and `POST /groups/sync-report`,
  `kyoube.studio` `POST /ask-levels`, and `kyoube.agent-rules`
  `POST /groups/apply`, `POST /reconcile` and `POST /revert` answer 403 unless the request body's
  `rulesToken` matches the **rules token**, or the caller's company role, read fresh from the core's
  members list, is owner or admin. The check runs before any work, so a refused request reads, writes
  and records nothing. The rules token is 32 random bytes in `kyoube/rules-token` on the home volume
  (mode 600, owned by `node`), created by `kyoube agent-rules` on its first run. Only the container's
  own processes can read it, so a request carrying it came from the kyoube CLI; the plugins compare it
  in constant time and read the file on every request, so a missing or unreadable file refuses that
  path. It travels only in POST bodies, never in a URL, and is never logged. The board key's user
  must be a member (any role) of each company for the agent working rules and group sync to run
  there, because the core refuses the key in any other company before a plugin runs; the token lets
  that member pass the owner-or-admin check without holding either role. **Residual:**
  code running inside the container (an agent's harness, the Terminal) can read the token, as it can
  the board key. Delete the file to rotate it; the next pass creates a new one.
- **Chat.** The core's Agent Chat routes skip the assignment check. A standing core patch
  (`groups-chat-open-assign-check`, `groups-chat-message-assign-check`) adds it, for protected agents,
  when a chat is opened and when a message is sent. Other chat actions in an open chat (answering an
  interaction card, uploading an attachment) are only checked against the chat's owner by the core.
  Someone who loses the right cannot reopen their chat panel; the conversation stays readable as an
  issue. Viewers cannot assign or chat with any agent on this core, which refuses their every
  non-GET request; agent-rules never gives a viewer an assignment grant.
- **Agent questions.** A standing core patch (`agent-questions-ask-level`) checks every question card
  an agent addresses to another agent: the asker's ask level (no agents, its line, any agent) and the
  per-task limits (one open, three in all). A question it lets through is answerable by the addressed
  agent or a person; every other card stays people-only. The check reads the level from the agent's
  metadata, which the loop copies from Studio once a minute. If the check cannot run, the question is
  refused. **Residuals:** any agent the core does not run at low trust can edit its own metadata, and
  so its own ask level, and its own `reportsTo`: the core lets an agent update its own record
  (`allow_self` on `agent_config:update`), even with **Can change agents** off. `agents:configure`
  (every new agent on core 2026.1012.0) extends that to other agents' records. A changed ask level is
  put back within a minute, built-in agents included, so it widens what that agent may ask for at
  most that long. An agent cannot make itself a built-in agent (held at its line) either: KyoubeAI
  reads the core's built-in marker by the core's own rule, and the core refuses to add or change a
  marker it would read.
  A changed `reportsTo` stays until someone changes it back, because the loop only reads it: it
  changes who is in an agent's line, and it shows in the activity log (`agent.updated`), not in the
  task's history. The per-task limits are checked just before the core creates the card, not under a
  lock, so an agent that sends questions at the same moment can go past them; each newer question
  still replaces the agent's older open one, but the agent the older one asked may already have been
  woken. Refused questions are not recorded, so `kyoube doctor` counts only questions that were let
  through.
- **Residual: an agent's groups do not hide it.** The core has no per-agent visibility, so people outside a group
  can still see its agents. Groups restrict giving work and chat, not seeing. Their tasks and runs
  follow the company's visibility mode (see Visibility, below).
- **Residual: people are shown by id and role.** The core's plugin API gives no display names.
- **Residual: `data.access` can hint at a colleague's group.** The Data page's `data.access` read
  builds its actor from a client-supplied user id (the existing model, see [Data](#data)), and returns
  that person's effective level, which now includes any group level. A member who sends a named
  colleague's id can therefore learn their level and, by comparing it with their role, whether a group
  sets it (not which group).

### Visibility

A company can be need-to-know (`docs/groups.md`, "Visibility"): operators and viewers then see the
projects of their groups and the tasks they are involved in, and owners, admins and instance admins
see everything. The mode is per company and defaults to open.

From 1.15 (core 2026.1023.0) the core also has private tasks and projects of its own
(`docs/groups.md`, "Private tasks and projects"). The two combine: a person sees a task only when
both allow it. The core treats every plugin as a non-member of a private task, so Kyoube's plugins
read nothing of one; that is the core's guarantee, and KyoubeAI does not widen it.

- **Where it is enforced.** In the core's authorization decision, the board branch of `decideBase`
  (`server/dist/services/authorization.js`), through the standing patch `visibility-board-decide`. The
  routes that ask that decision for a project or task read, a comment, a change (`issue:mutate`) or an
  assignment inherit the rule, and so do the lists and the UI built on them. The core's responsible-user
  intersection carries it to agent runs: an agent working for a restricted person is held to what
  that person may see. Nine more standing patches cover what the decision does not reach:
  - the live-events socket (`visibility-live-events`, which cuts every event for a restricted person
    down to its type and ids, with an activity's action name and a run's or agent's status kept (see
    below); from core 2026.1023.0 it runs on what the core's own privacy check
    already lets through, because that check passes plugin events whole and run events in full);
  - company search (`visibility-search-scope` and `visibility-search-filter`). For a restricted
    person the core's search runs once, from its first match, with a limit that has it read each kind
    of match to its own cap and cut nothing after merging them. Tasks the core found only through its
    typo-tolerant ("fuzzy") fallback are left out before any decision, agents are kept (every member
    sees them), and every other candidate goes through the decision: a task, a project, or an
    artifact through its task. The results, offset, counts, facets and whether there is more are
    worked out from the visible ones alone (the caps and the fallback are listed below);
  - the Inbox (`visibility-attention-filter`, in `server/dist/routes/attention.js`): its feed
    (`GET /companies/:companyId/attention`), its summary and badge (`/attention/summary`) and its task
    index (`/attention/tasks`), which check only membership and filter with the core's own
    private-task condition. For a restricted person the core reads every card the person has (in
    two reads, as its retention archive splits them), and the decision module keeps an item only
    when the person may read every task it names or derives from (the decision's `issue:read`, each
    task asked once). For an agent's decision that is its
    origin task and every task its options would act on, which the Inbox item does not carry: the
    module reads them from `decision_target_issues` in one query, and a decision aimed at a task the
    person may not read is left out, as the core's own decision history leaves it out. An agent's
    proposal to archive aging Inbox items (`POST /companies/:companyId/decision-archive-proposals`,
    rule key `attention.bulk_archive`) has no target rows: the items it names, with the agent's reason
    for each, are only in its snapshots and body and may be hidden from the person whatever its origin
    task, so it is left out for a restricted person, without judging the items. It leaves out
    every approval, which may name a task but is refused to a restricted person everywhere (below),
    and every item that names no task (join requests, budget and agent-error alerts, and a decision
    or failed run with no task); no such item can be addressed to one person, and every item that is
    (a question, a recovery action, a blocked task's request) names its task. It also leaves out a review the core
    marks stalled and a blocker that holds up other tasks ("blocks N tasks"), because the core works
    both out over every task, hidden ones included, and it takes the blocker off a blocked task's
    request to unblock it, because the core picks that blocker from all of them. A card that is
    evidence of another card's obligation (one card per obligation, from core 2026.1207.0) is kept
    only beside a lead the person gets: a review waiting on an approval goes with the approval. A
    provider limit's cards (one obligation for an AI account's limit window across tasks, or for one
    task's retries) are led instead by the core's own rule applied to the cards the person may see
    alone, taken in the core's sort order, so a card on a hidden task never decides which of them
    leads, and decides which view they show in or what they count only through the one thing the
    core settles from all of a group's cards: which of the person's own archives or snoozes applies
    to it (one made for a single retry of a task, before its retries were grouped, applies when any
    card of the group, hidden or not, includes that retry). The core takes "first" in the order it
    collects the cards in, which the filter cannot see, so a group whose cards are all visible can
    be led by another card than the core's own pick: in an account's window the core leads with the
    first it collected that needs a retry (else the first it collected), the filter with the first
    in its sort order; in a task's retries the two can differ only between runs with as many
    attempts and the same activity time. The view asked for, totals, the count of each kind, each
    view's count (For you is the
    badge), the waiting count, the next snooze, ranks, pages and cursors are worked out from the kept
    items by the core's own rules, in the core's order. The placement the members of any other
    obligation share is the core's, and may come from a member left out. On For you, the receipts of
    cards someone else handled for the person are kept only for a question about a task they may read
    or a decision whose every task they may read (not a proposal to archive aging items); the core
    reads at most 20 before this, so a receipt left out can keep a later one off the list. A failure
    answers an empty Inbox, never the core's. The Inbox's card actions are judged the same way:
    claiming, routing ("Route to @x") and closing a card (withdrawing its request, archiving or
    snoozing it: `POST /companies/:companyId/attention/:sourceKind/:sourceId/claim`, `/transfer` and
    `/close`), which the core finds with its own private-task condition. For a restricted person the
    module judges the card first: a question by its task, a decision by its origin task and every
    task its options act on, an approval never. A card on a task they may not read gets the core's
    own 404 for a card that does not exist (`Card not found`), and the core's action does not run.
    Archiving or snoozing finds the card in their Inbox as the filter builds it and acts on the card
    that leads its obligation there, with that card's version and task, never a hidden lead's; the
    core's answer that someone else already answered a request (409) is given only for a question or
    decision they may see. A failure, or the module missing, answers no card;
  - task creation by a person who names no assignee, which the core does not check
    (`visibility-create-check`, `visibility-create-child-check` and `visibility-create-plan-check`);
  - a company import into an existing company (`visibility-import-check`, in
    `server/dist/routes/companies.js`): `POST /companies/import`, `/companies/import/preview` and the
    chunked `/companies/import/transfers/:transferId/preview` and `/apply`, which check only company
    membership for the target, so any member but a viewer could import with the replace strategy,
    updating existing projects, agents and skills matched by slug (hidden projects included), and
    the preview lists by name the existing projects and agents it would update. The target is in the
    request body, or in a zip upload's meta that only the handler reads, so the route gate cannot see
    it: after the core's own check the patch asks the decision for company scope in the target
    company and refuses a restricted person with the decision's 403 (an import job started
    asynchronously fails with that error). A new company is the core's (instance admins only);
  - every route addressed by a task or project id, or by a task identifier such as `PAP-17`
    (`visibility-route-gate`, in `server/dist/app.js`). Many of these check only company membership:
    deleting a task, and reading or changing its documents, interactions, approval links, queued
    comments, work products, attachment uploads, cost summary, cases, live runs and tree holds; and
    changing, deleting or configuring a project. The gate asks the decision for the task or project first and answers a
    person's visibility denial with the core's own 404 (`Issue not found`, `Project not found`), on
    every method a route of the core answers there (`GET`, `HEAD`, `POST`, `PUT`, `PATCH` and
    `DELETE`). Like every entry of the gate that reads a row, it judges neither `OPTIONS`, which
    Express answers from the path alone, nor a method no route of the core is registered for: those
    get the core's answer whatever the id. It
    looks an id up however Postgres reads the UUID (upper case, in braces, with some or all of its
    hyphens left out or one after any group of four digits), since the core passes a ref it cannot
    resolve on to its handlers and Postgres reads every such spelling as the same row; a ref wrapped
    in whitespace is trimmed and judged as the id it wraps; any other spelling, which Postgres
    refuses, goes on to the core; identifiers and project shortnames are
    looked up as the core resolves them. Under a task's MCP app views and its tool calls' progress
    (core 2026.1207.0: every request under `/issues/:issueId/mcp-app-views` and
    `/issues/:issueId/tool-call-progress`, `routes/mcp-apps.js`, and a view's tool call,
    `POST /issues/:issueId/mcp-app-views/:viewId/tool-calls`, `routes/tool-access.js`), the core
    answers a task it does not find `Task not found`, and a tool call whose task or view id is no
    UUID `View not found`, on every method; the gate answers a hidden task there as the core answers
    a missing one of the same form.
    The same gate stands in front of company-wide reads that check only company membership and show
    hidden tasks' content:
    - `GET /companies/:companyId/artifacts`: the agent documents, work products and attachments of
      every task, with the task's title and project name. Both the Artifacts page and an agent's
      artifacts list read it.
    - `GET /companies/:companyId/tools/action-requests`: tool action requests (pending ones, or
      resolved ones through `?status=`), each with its task id, its preview and its full arguments.
    - `GET /tool-connections/:connectionId/activity`: a connection's latest tool calls, with their
      argument, request and result summaries and each task's title. The connection can be named by
      id or by uid. The gate reads the ref as the core does: by id when it passes the core's UUID
      test, as a uid otherwise. A uid is unique only within a company, so the gate refuses when any
      company with that uid restricts the person.
    - every read under `/cases/:caseId` (`routes/cases.js` and, from core 2026.1117.0,
      `routes/case-handoffs.js`): the case itself, its events, its documents with their revisions and
      annotations, and its handoffs. The core's Cases are an experimental feature, off by default.
      From core 2026.1117.0 the core checks these itself too: it reads a case only for someone who
      may read every task and project the case keeps as a source (through the decision, so
      need-to-know applies), or who has company scope for a case with none.
    - every request under `/chat-endpoints/:endpointId` (`routes/chat-channels.js`), writes
      included. Its reads (the endpoint, its test status, resources, principals, conversations,
      activity and publication status, and its GitHub configuration, reviews, personal connections
      and repositories) show chat-linked conversations and tasks. Among its writes, publishing a
      comment to a chat conversation (`POST …/conversations/:conversationId/publications`) answers
      the comment's body and posts it to the external chat, and the core checks only membership.
    - `GET /companies/:companyId/agents/:agentId/grok-binding` (new in core 2026.1117.0,
      `routes/grok-bot.js`): the Grok agent's binding, with its current task's identifier and title
      and how many tasks it has queued.
    - `GET /companies/:companyId/attention/history`: the Inbox's history of resolved decisions and
      questions, with their tasks' identifiers, titles and projects (`services/decision-history.js`).
      Its search, filters and pages run in the database over every task, so it is refused rather
      than filtered like the rest of the Inbox.
    - `GET /companies/:companyId/decisions` and `/decisions/stats` (`routes/decisions.js`): every
      agent decision in the company with its title, body, options (each effect's target task), the
      snapshots of its target tasks, its origin task and its executions, or counts over all of them.
      Their filters and pages run in the database over every decision, so they are refused rather
      than filtered; a restricted person reaches their decisions through the Inbox.
    - `GET /companies/:companyId/decision-training` and `/decision-training/export.jsonl`
      (`routes/decision-training.js`): every decision-training example, each with its full snapshot
      of its task up to the decision (its comments, runs and workspaces), and the JSONL export of them
      all, filtered only by the core's private-task condition. Creating or previewing an example
      (`POST`) asks the decision about its task and keeps the core's checks, and so does one example
      (`/decision-training/:id`).
    - `GET /companies/:companyId/feedback-traces` (`routes/companies.js`): every feedback trace in the
      company (votes on agent output with their task and, on request, their payload), with no read
      filter at all. A task's own traces (`/issues/:issueId/feedback-traces`) follow the task.
    - `GET /issues/:issueId/decision-receipts` (`routes/issues.js`): the resolved decisions of the
      person's own conversation with an agent, picked by the core's own SQL, with their titles, chosen
      options, agent and project names and origin tasks. A decision aimed at a hidden task, or coming
      from a task of the conversation hidden from the person, would be among them, and the gate cannot
      cut the list down, so it is refused in the task's company.
    - `GET /companies/:companyId/users/:userSlug/profile` (`routes/user-profiles.js`): a member's
      profile, with the 8 tasks the member was last involved in (created, assigned or commented on)
      with their identifiers, titles and statuses, their 12 latest activity entries with details, and
      their costs by agent over those tasks. The core leaves out only deleted and harness tasks, and
      the slug names a member by id, name or email, so the gate cannot tell a person's own profile
      from another's cheaply; it refuses every profile, the person's own included. The account menu's
      profile link then shows "User profile not found for this organization."
    - `GET /companies/:companyId/attention/run-history` (new in core 2026.1207.0,
      `routes/attention.js`): the Inbox's history of failed and waiting runs, each with its task's
      identifier, title and status, picked by the core's own private-task condition alone.
    - `GET /companies/:companyId/assigned-work-invariant` (new in core 2026.1207.0, `routes/agents.js`):
      how many open assigned tasks have nothing running, with a sample of up to 20 tasks' identifiers
      and statuses, counted by the core's own private-task condition alone.

    There the gate asks the decision for company scope in the company the path names, or in the
    connection's, the case's, the chat endpoint's or the task's company. It answers a person it refuses
    with the core's own 403 for a company-wide page.

    The company's list of cases (`GET /companies/:companyId/cases`) is not gated: it carries the
    cases' own rows (title, summary and fields) and no linked task's content. Nor is its list of chat
    endpoints (`GET /companies/:companyId/chat-endpoints`), which carries each endpoint's own record
    (its agent, connection name and health) and no task.

    Core 2026.1117.0 has no pipelines (`routes/pipelines.js` is gone), so the gate's pipeline entries
    of 1.18.3 (the pipeline cases under `/cases/:caseId`, `GET /pipelines/:pipelineId/cases`, and the
    company's lists of pipeline cases needing attention and of case events) went with them.

    In front of `GET /companies/:companyId/tools/runs/:runId/decisions` (a run's tool calls with
    their argument and result summaries, and their action requests with their full arguments; the
    run panel reads it), the gate asks the decision about each task the run worked for, as it does
    for a task. Those tasks are the one the run is bound to, and every task its tool calls were made
    for. A person refused any of them gets the core's own 404 for a run it does not find
    (`Run not found`), so the refusal reads as a missing run. A run of no task, or of another company
    than the path's, goes on to the core.

    In front of answering a run's runtime request (`POST /heartbeat-runs/:runId/runtime-requests/
    :requestId/resolve`, `routes/agents.js`: an approval or a question a running agent waits on, which
    the core finds by the run with membership alone), the gate asks the decision about each task the
    run worked for in the same way, in the run's own company, and answers a person refused any of them
    with the core's own 404 for the run (`Heartbeat run not found`). A run of no task, an unknown run
    and an id the core does not take (it answers 400) go on to the core.

    In front of every request under `/decisions/:decisionId` (reading one decision, and deciding,
    dismissing or cancelling it, `routes/decisions.js`, which find it by company membership alone),
    the gate asks the decision about the decision's origin task and every task its options act on
    (`decision_target_issues`), as the Inbox filter does, on reads and `POST`, the only methods the
    core serves there. A person refused any of
    them gets the core's own 404 (`Decision not found`). A decision the gate cannot judge by its
    tasks (none recorded, one gone, or one of another company) is judged by company scope in its
    company, which refuses a restricted person and nobody else, and so is a proposal to archive aging
    Inbox items (rule key `attention.bulk_archive`), whose items are named only in its snapshots and
    body. An unknown id, or a decision of another company, goes on to the core.

    In front of the decision triage, retention and queue-item routes (`routes/decision-queues.js`:
    reading or setting an Inbox item's triage, `GET` and `PUT /companies/:companyId/decision-triage/
    :sourceKind/:sourceId`; keeping, archiving or reviving it, `PATCH …/decision-retention/:sourceKind/
    :sourceId` and `POST …/archive` and `…/revive`; and adding it to or removing it from a queue,
    `POST …/decision-queues/:key/items` with the item in its body and `DELETE …/items/:sourceKind/
    :sourceId`), the gate judges an item of kind `decision` as it judges `/decisions/:decisionId`, on
    every method these routes answer. The core checks only the decision's origin task there, so
    without the gate a restricted person could triage, keep, archive or revive a decision aimed at a hidden task, given
    its id; archiving changes every member's Inbox. A person refused it gets the core's own 404
    (`Attention source not found`). Other kinds of item keep the core's own check, which asks the
    decision about the item's task; a decision of another company than the path's goes on to the core.

    In front of every request under `/feedback-traces/:traceId` (one feedback trace and its bundle,
    `routes/issues.js`, which check only membership), the gate asks the decision about the trace's
    task, as it does for a task. A person refused it gets the core's own 404 (`Feedback trace not
    found`). A trace whose task is gone, or of another company, is judged by company scope.

    A skill's test runs (`/companies/:companyId/skills/:skillId/test-runs`, `routes/company-skills.js`)
    are read with membership alone: the list, with each run's input and output snapshots and harness
    task description, and one run, with its harness task's identifier, title, documents,
    interactions, attachments and work products. Cancelling or deleting a run (which cancel or hide
    its harness task, a task the core makes private to a project) asks membership and the skill
    policy. The gate refuses all of it to a restricted person as company-wide: every read there, one
    run's page included, with the 403 for a company-wide page, and every change under a run with the
    403 for company-wide settings. Every run answers alike, whether it is hidden, visible or missing,
    and whether or not they may see its task. Starting a run keeps the core's checks, which ask the
    decision.

    Some features are refused to a restricted person with a 403 because they show or act on work
    across the company. Each item says which of its requests are refused, reads, writes or both, and
    what the core checks there; most check membership alone:
    - approvals by id: every request under `/approvals/:approvalId` (`routes/approvals.js`), reads and
      writes. The core already refuses the approval list and one approval as company scope; deciding
      one (approve, reject, request a revision, resubmit) and its comments find it with membership
      alone. The answer is the core's own ("Approvals are outside this actor's authorization
      boundary");
    - routines, reads and writes, each found with membership alone: the company's list and creating
      one (`GET` and `POST /companies/:companyId/routines`), and every request under
      `/routines/:routineId` and `/routine-triggers/:triggerId` (`routes/routines.js`): a routine's
      detail, revisions, description annotations, runs and triggers, changing or running it, and
      changing, deleting or rotating the secret of a trigger. A routine names its project, assignee
      and parent task, and creates tasks when it runs. Every routine is refused, those of projects the
      person sees included ("Routines are outside this actor's authorization boundary"). The public
      trigger fire (`POST /routine-triggers/public/:publicId/fire`) is a webhook with no person behind
      it and is not judged. A built-in agent's routine is refused too: running it and turning its
      schedule on or off (`POST /companies/:companyId/built-in-agents/:key/routines/:routineKey/run`,
      `/enable` and `/disable`, `routes/built-in-agents.js`, for anyone holding `tasks:assign`). A run
      creates a task with no project, created by whoever ran it and theirs to answer for, on which the
      Reflection coach reviews every agent's recent work and the Summarizer summarizes every project.
      The built-in agents are experimental and off by default; their list and status stay open
      (below);
    - status cards, reads and writes, each found with membership alone: the company's list and
      creating one (`GET` and `POST /companies/:companyId/status-cards`), and every request under
      `/status-cards/:cardId` (`routes/status-cards.js`): a card with its summary of the tasks its
      query matches, its updates, summary revisions and dry run, and changing, recompiling, refreshing
      or deleting it. The core filters the list and a card only by its own private-task condition, so
      a card's summary can name hidden tasks ("Status cards are outside this actor's authorization
      boundary"). The core's status cards are experimental, off by default;
    - summaries, reads and writes: a project's or a workspace's generated summary and its revisions,
      and writing or generating one (`/companies/:companyId/summary-slots/:scopeKind/:slotKey`,
      `routes/summary-slots.js`), which the core reads by the scope's id with membership alone, a
      hidden project's included (the 403 for a company-wide page). The core's summaries are
      experimental, off by default;
    - an agent's task sessions and runtime state (reads), and resetting its session (a write)
      (`GET /agents/:agentId/task-sessions`, `GET /agents/:agentId/runtime-state` and
      `POST /agents/:agentId/runtime-state/reset-session`, `routes/agents.js`): the agent's session
      for each task it has worked on, hidden ones included, and its runtime state, which the core
      allows to anyone who may create agents (owners and admins by default). The gate reads the agent ref as
      the core does: an id, or a shortname in the company the `companyId` query names ("Agent runtime
      state is outside this actor's authorization boundary"). The rest of an agent's routes is not
      gated: agents are visible to every member (below);
    - sending email from a task, a write (`POST /companies/:companyId/email/send`, `routes/email.js`),
      which queues an email from the task the body names, with that task's attachments, out of the
      instance, and checks only membership. Only sending is refused (the 403 for company-wide
      settings); a task's email thread follows the task, and the email connections, inboxes and a
      delivery keep the core's checks;
    - browsing or scanning project workspaces for skills, writes (`POST /companies/:companyId/skills/
      browse-project` and `…/skills/scan-projects`, `routes/company-skills.js`), which list any
      project's workspace files, a hidden project's included, to whoever may import skills. The rest
      of the Skills page keeps the core's checks (the 403 for company-wide settings);
    - previewing or installing a team from the catalogue, writes
      (`POST /companies/:companyId/teams/catalog/:catalogId/preview` and `…/install`,
      `routes/teams-catalog.js`), whose import preview reads every project of the company and names
      the one a bundled team's project would collide with, its id and name, a hidden one's included.
      The core checks only that the person is a member who is not a viewer for the preview (a
      `POST`), and membership with `agents:create` for the install. Only these are refused (the 403 for company-wide settings); the catalogue and the list
      of installed teams stay open;
    - agents' secret proposals, reads and writes (`/companies/:companyId/secret-proposals`,
      `routes/secrets.js`): the list, each with its justification, origin task and run, which the
      core shows to any member, and approving or rejecting one (the 403 for a company-wide page, or
      for company-wide settings);
    - a secret's usage, a read (`GET /secrets/:secretId/usage`, `routes/secrets.js`), which labels
      every place the secret is bound with its target's name: a project's, a hidden one's included, a
      routine's title or an agent's name. The core checks only membership in the secret's company. The
      gate refuses the read ("Secret usage is outside this actor's authorization boundary"); the list
      of secrets, a secret's own record and its changes keep the core's checks;
    - accounting, reads and writes (`/companies/:companyId/accounting/…`, `routes/costs.js`): the
      ledger's health and inspection, invoices and cost adjustments (run, agent and cost-event ids
      with token and cost amounts), which the core allows to any member while its Costs pages ask
      company scope, and repairing, retrying, importing or adjusting them;
    - the headless API of core 2026.1207.0 (`routes/headless-queues-events.js` and
      `routes/headless-channels-schemas.js`, which check membership and the caller's role alone), where
      it reaches tasks across the company: its event stream and long poll, reads
      (`GET /companies/:companyId/events/stream` and `/events/wait`, filtered only by the core's own
      private-task check of each event); channels, reads and writes (every request under
      `/companies/:companyId/channels`: the channels with their task counts, their members and threads
      of tasks, and creating or changing a channel, its members, or posting a task into it, whose
      repeated post answers the task an earlier post made); scheduled messages, reads and writes (every
      request under `/companies/:companyId/schedules`); claiming a queue's next ready task, a write
      (`POST /companies/:companyId/tasks/claim`, chosen by the core's private-task condition alone);
      creating tasks in a batch, a write (`POST /companies/:companyId/issues/batch`, whose needs name
      other tasks without a read check); and the company's task list where the headless API answers
      it, a read (`GET /companies/:companyId/issues` with `headless=1` or `true`, `ready`, `after`,
      `assignee` or `project`, or a `label` filter with `=`, from anyone but an MCP OAuth client), which
      lists tasks by the core's private-task condition alone. Any other request for the list goes on to
      the core's own list, which asks the decision about each task, and so does the web app's, which
      sends none of those parameters. The reads get the 403 for a company-wide page ("Company scope is
      outside this actor's authorization boundary"), the writes the 403 for company-wide settings. The
      headless API's task actions under `/issues/:issueId` (claiming, renewing, releasing, completing
      or failing a claim, assigning, handing off, cancelling, reopening, reading or changing its
      dependencies, asking, confirming, approving, rejecting, `routes/headless-queues-events.js`, and
      changing its key-value labels, `PATCH /issues/:issueId/kv-labels`) answer a ref they cannot
      resolve with their own `Issue '<ref>' not found` (the queue's actions answer a task of a company
      the person is not in so too), where the task gate answers a hidden task `Issue not found`, and adding a dependency answers a
      task in a private channel with the channel's path. So the route gate refuses a person restricted
      in the task's company every one of them before the task gate, with one 403 ("Headless task
      actions are outside this actor's authorization boundary") whether the ref names a task they may
      see, a hidden one, another company's or none: it asks company scope in the companies of the tasks
      the ref names when they are all the person's, and in every company of theirs otherwise. Someone
      restricted in none of those keeps the core's route, still behind the task gate. The headless
      API's reads and changes of one task that it passes on to `routes/issues.js` when it cannot
      resolve the ref (`GET` and `PATCH /issues/:issueId`, `POST /issues/:issueId/comments`) answer
      that ref with the core's own `Issue not found`, so they keep the task gate, and the headless
      API's company schemas (`/companies/:companyId/schemas`) carry no task and stay open;
    - the Responsibilities of core 2026.1207.0 (experimental, off unless the instance turns
      `enableResponsibilities` on), reads and writes: every request under
      `/companies/:companyId/responsibilities`, `/responsibility-areas`, `/responsibility-dashboard`
      and `/responsibility-links`, under `/responsibilities/:responsibilityId`, `PATCH` and `DELETE
      /responsibility-areas/:areaId`, `POST /responsibility-dashboard-versions/:versionId/restore`, and
      the Responsibilities' routes under a task (`/issues/:issueId/automation-conversation`,
      `/automation-proposals`, `/bar-proposals` and `/dashboard-changes`, reads and `POST`). A
      responsibility's overview, summary, runs, metrics and status reports read the tasks filed under
      it with the core's private-task condition alone, and filing names tasks by id; under a task the
      core answers every id "Responsibilities are not enabled" while the feature is off, before it
      looks the task up, where the task gate answers a hidden task `Issue not found`. The gate refuses
      a restricted person all of them, whatever the flag says and whatever the path names: the
      company's reads get the 403 for a company-wide page, its writes the 403 for company-wide
      settings, and the rest one 403 ("Responsibilities are outside this actor's authorization
      boundary"), the routes under a task asking as the headless task actions do.

    Where such a path names one row (an approval, a routine, a trigger, a status card, an agent, a
    secret, a responsibility, a responsibility area, a dashboard version), the
    gate reads that row's company with one read by the row's id (`ROW_COMPANY` in
    `packages/visibility`) and asks the decision for company scope there. An id that is no UUID (an
    agent's shortname aside), or that names no row, goes on to the core.

    The gate judges only reads on these paths, except under `/chat-endpoints/:endpointId`,
    `/decisions/:decisionId`, `/feedback-traces/:traceId`, the decision-queue
    routes (a queue's list of items aside, which names no item) and the features refused whole above
    (a secret's usage, a read, and a built-in agent's routines, changes only, aside), where it judges
    every method the core's routes there answer:
    reads and `POST` under a decision, an approval and an agent's runtime state, reads, `POST` and
    `PATCH` under a routine, `POST`, `PATCH` and `DELETE` under a routine trigger (no read is served
    there), reads under a feedback trace, `PATCH` and `DELETE` under a responsibility area, `POST`
    under a dashboard version, reads and `POST` on the Responsibilities' routes under a task, and all
    six elsewhere. It judges only writes under a run's
    runtime requests (`POST`, the only method served there), on a built-in agent's routines (running
    one and turning its schedule on or off), the email send, the skills browse and scan, a skill test
    run's cancel and delete and the catalogue team preview and install above, and on four more. The
    first is changes to the company's observability export (`PUT` and
    `DELETE /companies/:companyId/observability`, and
    `POST /companies/:companyId/observability/test`, `routes/agent-observability.js`), which send
    every agent run's telemetry to a destination of the caller's choosing. The core allows them to
    any member but a viewer who may configure AI connections (`connections:configure`), not only
    owners and admins; the gate refuses them to a restricted person with a 403 ("Company-wide
    settings are outside this actor's authorization boundary"). Reading the settings (`GET`) stays
    open: it carries the configuration only. The other two are the company export:
    `POST /companies/:companyId/export`, `/exports` and `/exports/preview` (`routes/companies.js`),
    whose answer is the whole company's bundle, every task with its comments and documents included,
    and which the core allows to any member but a viewer. The gate refuses them to a restricted person
    with the same 403. `GET /companies/:companyId/export/fidelity` stays open: it answers company-wide
    counts only. No route downloads a finished export; the bundle is the answer to the POST. The
    fourth is the company import into the path's company (`POST /companies/:companyId/imports/preview`
    and `/imports/apply`, `routes/companies.js`, which refuse the replace strategy), refused to a
    restricted person with the same 403; the import that names its company in its body is checked in
    its handler (above). Since 1.21 a person's apply there also asks the import-target rule,
    permission to create agents for new agents and permission to create skills for company skills.
    Otherwise the route checks no more than membership, and the preview names what the import would
    update. The
    core's other writes under these paths keep the core's own checks: making a trust rule from an
    action request, and the writes to a case (its fields, documents, annotations, attachments, links
    and handoffs), which core 2026.1117.0 checks with its own case access. From core 2026.1117.0 linking a task to a case (`POST /cases/:caseId/links`)
    asks the decision whether the person may read the task, so need-to-know applies there too.

  Ten entries in all, in `docker/core-patches/patches.mjs`. The decision module is
  `/opt/kyoube/visibility/decide.mjs`, built from `packages/visibility`. What none of them covers is
  listed below.
- **The policy.** The groups plugin compiles each need-to-know company's groups into
  `/kyoubeai/kyoube/visibility/index.json` (every company's mode) and `<companyId>.json` (who sees
  everything, and who sees each project) on the home volume. It rewrites them on every group or mode
  change, at worker start and every five minutes. It always writes to that fixed path, the one the
  core reads, and logs a warning at start when the configured home is not `/kyoubeai`. The core and
  the Files and notify plugins re-check them every two seconds. The plugin's database stays the source
  of truth; the files are what the core reads.
- **It fails closed.** An index or a need-to-know company's file that cannot be read or parsed, a
  company id that is not a UUID (once the index exists; a company id in upper case is read as the
  same company), or a decision module that does not load, refuses the covered actions to operators
  and viewers and finds nothing in search for them. Owners, admins and instance admins keep their
  access, so a broken policy cannot lock out the people who fix it. A lookup that fails while the
  decision judges a restricted person (reading a task, say) refuses that person. A closed state is
  re-read at the next two-second check. No index at all means the feature was never turned on, which
  is open.
- **A failed read of a person's role reaches owners too.** The decision reads the person's company
  role before it can tell an owner from an operator. When that read fails (a database error, say),
  in a company that is need-to-know or whose policy cannot be read, the decision refuses the covered
  action to the person whatever their role, owners and admins included, until a read succeeds. The
  covered actions include the agent-action and tool audits. Instance admins keep their access: the
  core allows them before it asks.
- **How fresh a decision is.** The decision keeps a person's company role and the company's task facts
  (each task's project, parent and the people it names) for less than two seconds from the start of
  the read that gave them, so a change of role or of the people a task names applies within two
  seconds. From 1.75 seconds a decision starts the next read in the background and is answered with
  what it has; that read is only ever started by a decision made outside a database transaction (the
  core also decides inside transactions), so it never runs on a transaction its caller has finished.
- **A failed check in the route gate reaches owners too.** The gate looks up a task, a project, a
  run's tasks, a tool connection, a case, a chat endpoint, a decision and its tasks, a feedback
  trace, an environment lease's task, or the company of an approval, a routine, a routine trigger, a
  status card, an agent or a secret, then asks the decision about it. When either throws (a database error, say), the gate cannot tell whether the
  person may see it. It then answers `503` to every person, owners and admins included, for as long
  as the failure lasts. On the company-wide reads and a run's tool decisions above, it does this only
  for a read; on a run's runtime requests, a built-in agent's routines, the email send, the skills
  browse and scan, a skill test run's cancel and delete, the catalogue team preview and install, the
  observability export, the company export and the import into the path's company only for a change;
  and under a chat endpoint, one decision, a decision-queue item, a feedback trace or a feature
  refused whole for each method the gate judges there, as listed above (a secret's usage and an
  environment lease only for a read).
  It does so only where need-to-know may be on:
  - for a failed decision, when the company it was about is need-to-know or its policy cannot be
    read;
  - for a failed lookup, which leaves the company unknown, when any company on the instance is
    need-to-know or the index cannot be read.

  Where it can tell need-to-know is off (no index, or the company or every company open), the
  request goes on to the core's route as before. Agents are not gated, so they never get this answer.
- **A module that does not load reaches owners too.** The image checks at build that the module
  loads, so this needs a broken image. Until the image is fixed:
  - every live-events socket carries stripped events, owners' and admins' included;
  - every task and project route the gate covers answers 404 to every person, owners and admins
    included;
  - every request under the company-wide reads' paths, the observability export's and the paths of
    the features refused whole answers 403 to every person, writes and reads included;
  - every request for a run's tool decisions, every answer to a run's runtime request, every request
    under `/decisions/:decisionId`, `/feedback-traces/:traceId` and one environment lease, and every
    decision triage, retention and queue-item request (a
    queue's list of items included, whatever the item's kind), answers 404 to every person;
  - operators and viewers get an empty Inbox (the decision refuses them company scope), and nothing
    is read for it.

  Agents are not gated. `kyoube doctor` shows it, with the module, the ten patches (by marker
  count: one in `authorization.js`, one in `live-events-ws.js`, five in `routes/issues.js`, one in
  `app.js`, one in `routes/attention.js`, three in `routes/companies.js`), the policy files, and the
  home directory.
- **Shadow mode must stay off.** `PAPERCLIP_RESPONSIBLE_USER_AUTHZ_MODE=shadow` and
  `PAPERCLIP_RESPONSIBLE_USER_AUTHZ_SHADOW` turn the core's responsible-user check into a log line.
  With either set on a need-to-know instance, an agent run reaches past what the person it works for
  may see. `kyoube doctor` fails on them, and on a deployment mode other than `authenticated`.
- **Switching.** Only owners and admins switch a company, with the caller's role re-read from the core.
  Switching on needs a valid licence and is audited like any group change; switching off never needs
  one. An existing need-to-know company stays enforced if the licence lapses.
- **The Files and notify plugins** check the same policy: Files before it serves a project's folder,
  and notify before it tells a person about a task or an approval. Studio reads tasks through the
  core (see [Studio](#studio)).
- **Plugin routes.** The core judges nothing in what a plugin's own routes answer. It hands a
  plugin's UI data and actions, its streams and its API routes (`/plugins/:pluginId/data/:key`,
  `/actions/:key`, `/bridge/…` and `/api/…`) to the plugin's worker, which reads tasks through the
  host as the plugin (with the core's privacy actor, which hides core-private tasks), not as the
  person. So need-to-know reaches a plugin's answer only where the plugin checks it itself. These
  routes carry every plugin's UI, KyoubeAI's own included, and are not refused. The agent tool route,
  `/plugins/tools/execute`, refuses every person since 1.20.1
  ([Who can run an agent's tools](#who-can-run-an-agents-tools)). KyoubeAI's seven plugins, for a
  restricted person:

  | Plugin | What its handlers can return | What keeps out a hidden task |
  |---|---|---|
  | Studio | agents' records, their access controls and ask levels (owners and admins), and the company's agent, member and project counts | its worker reads no task; the browser reads tasks through the core as the person |
  | Files | a project folder's files, and the project of a task for the toolbar button | its own check of the policy before every folder, and before it names a task's project |
  | Apps | Data tables, apps, connections, typed decisions and groups; the tasks an app started | its own check of the policy before it answers about an app's task (below); the guardrail's cards go on the agent's own task, read through the core |
  | Notify | push notices with a task's identifier and title | `canReadTask` before every task notice; approvals are not sent to restricted people; failure notices go to owners and admins and name no task |
  | Agent rules | agents' protection and group access | owners, admins and the kyoube CLI only; it reads no task |
  | Terminal | a shell on the instance | roles only (owners and admins by default); a shell reaches everything (below) |
  | Licence | the licence's status | it reads no task |

  A plugin's logs and job runs are readable by any member of a company the plugin serves:
  `GET /plugins/:pluginId/logs`, `/dashboard` and `/jobs/:jobId/runs` (`routes/plugins.js`) answer a
  board member the records of their own companies as the plugin wrote them, and the core judges
  nothing in them. KyoubeAI's seven plugins write none there: their log lines (ids, route keys, error
  messages and, from Files, a changed file's path; no task title, comment or file content) go to the
  server's own log instead, they record no metrics, and a job run carries no company, so only
  instance admins see one.

What is not covered:

- **Residual: a few write routes addressed by an attachment or work-product id check only company
  membership.** `DELETE /attachments/:id` and `PATCH`/`DELETE /work-products/:id` are not addressed by
  a task, and the gate has no entry for them. Both rows name their task (`issue_attachments.issue_id`,
  `issue_work_products.issue_id`), so a row kind of the gate (`ROW_TASK` in
  `packages/visibility/src/route-gate.ts`, as for an environment lease) could judge them by it; this is
  a known gap, not closed in 1.19.0. Those ids are UUIDs that only the hidden task's own pages
  show. Reading an attachment's content goes through the decision.
- **Residual: a tool action request is acted on by its id.** Approving, declining or making a trust
  rule from a tool action request still checks only membership, so a person who holds the id of a
  hidden task's request can act on it and read its arguments. The routes are
  `POST /tool-gateway/action-requests/:id/approve` and `/decline`, and
  `POST /companies/:companyId/tools/action-requests/:id/trust-rule`. They check only that the
  person is a member who is not a viewer. The approve and decline answers carry the request with
  its arguments, and approving one that has run also returns the call's result summary.

  Such an id still reaches a restricted person in one place: the trust rules list
  (`GET /companies/:companyId/tools/trust-rules`, any member). A trust rule made from a request
  names it in `config.trustRule.sourceActionRequestId` and, unless its maker wrote their own, in its
  description. The tool policies list (`/tools/policies`) leaves trust rules out.

  These sources were checked and carry no such id for a restricted person:
  - the list of action requests, a connection's activity and the tool audit (refused);
  - the Inbox (only items whose tasks they may see; its history is refused);
  - a run's tool decisions (refused when a task the run worked for is hidden from them);
  - the hidden task's thread (the route gate answers 404);
  - approvals, the activity log and run transcripts (refused as company-wide pages);
  - live events (for them an activity event keeps its actor, action, entity and run ids but no
    details, a run or agent status event keeps its id, run, task and agent ids and its status, and
    every other event type has no payload);
  - notifications (the core's delivery queues are internal, and KyoubeAI's notify plugin sends
    nothing about tool actions).
- **Closed in 1.20.1: a member could mint a tool session for an active run.**
  `POST /tool-gateway/sessions` (`routes/tool-gateway.js`) took a company, an agent and a run in its
  body and checked only that the person was a member of the company; the core then checked that the
  run was the agent's, in that company and still active (`services/tool-gateway.js`,
  `resolveRunContext`). The answer was a session token with which the person could list and call
  that run's tools (`GET /tool-gateway/tools`, `POST /tool-gateway/tools/call`) in the run's task
  context, a run of a hidden task included; run ids reach a restricted person through live events.
  Since 1.20.1 the standing core patch `tool-session-agents-only` refuses every person on the route,
  and agents still open their own ([Who can run an agent's tools](#who-can-run-an-agents-tools)).
- **Residual: an email sent from a hidden task can be read by its publication id.**
  `GET /companies/:companyId/email/deliveries/:publicationId` is addressed by the publication, not
  the task, so the gate does not see it, and the core's own read check there only runs for agents; a
  person is checked for company membership alone. A restricted person who learns a publication id
  (a UUID shown on the hidden task's email thread) can read that one delivery record. Resolving a
  delivery needs an owner or admin, so it has no such gap.
- **Residual: a visible task names hidden work.** A task the person can see still shows the titles of
  its hidden ancestors, the name of its project when that project is hidden, and its blocked-by and
  blocks relations. Search keeps an artifact of a visible task with its `issueTitle` and `projectName`,
  and, from core 2026.1117.0, a visible task's `blockerAttention` (services/company-search.js): its
  blocker state and counts of unresolved, covered, stalled and attention-needing blockers, hidden
  blockers included, with no blocker's title, id or identifier.
- **Residual: search reads a fixed number of matches of each kind, and finds no typos.** The core's
  search reads at most 251 tasks, 251 agents, 251 projects and 100 artifacts for a query, each kind in
  the core's own order for that kind (tasks as the search ranks them, the others most recently changed
  first). A visible match that is not among the first 251 matches of its kind in that order (100 for
  artifacts) is not found by a restricted person's search, however well it matches. When more than
  101 work products match, hidden ones among them can push a visible work product out of that read,
  and its file can then show up as an attachment of its own, because the core drops an attachment
  that duplicates a work product only for the work products it reads. In core 2026.1117.0's search
  code, as in 2026.1023.0's, these are the only ways hidden matches change a restricted person's answer, and both need more
  matches of one kind than its cap. A restricted person's search also returns no typo-tolerant
  ("fuzzy") task matches: the core looks for those only when no task matches the query as typed,
  hidden tasks and their comments and documents included, so returning them would tell the person
  whether hidden content has the words. The time a search takes can still tell them that, because
  the core runs its typo-tolerant scan only when nothing matches as typed. Lists and links still
  reach what search does not find.
- **Residual: dashboard and sidebar counts are company-wide.** `GET /api/companies/:id/dashboard` and
  `/sidebar-badges` answer a restricted person with the company's aggregate counts: open and in-progress
  totals, agent, cost and chart data. They carry no titles. Other count-only answers are company-wide
  too: the recovery report (`/companies/:companyId/recovery-observability`, recoveries by week and
  cause), the agent and task counts of each of the person's companies (`GET /companies/stats`), and a
  tool connection's daily call counts, its review counts and the apps needing attention
  (`/tool-connections/:connectionId/usage` and `/review-counts`, `/companies/:companyId/tools/apps/attention`),
  and the content a tool connection has stored and its deletion's progress
  (`GET /tool-connections/:connectionId/stored-content` and `/stored-content/deletion`, core
  2026.1207.0: tool calls, approvals, app views and runs counted, for whoever may configure the
  connection). Deleting that content (`POST /tool-connections/:connectionId/stored-content/deletion`)
  erases the stored tool content of every run that used the connection, hidden tasks' runs included,
  and answers counts only.
- **Residual: approvals are invisible to restricted people, including on their own tasks.** The core
  refuses them the approval list and one approval as company scope. Deciding one by its id (approve,
  reject, request a revision, resubmit) and its comments check only membership in the core, so the
  route gate refuses a restricted person every request under `/approvals/:id` with the core's own
  403 ("Approvals are outside this actor's authorization boundary"). A restricted person cannot see,
  decide or comment on any approval, including one on their own task. The Inbox leaves them out too.
- **Residual: a restricted person's Inbox is built only from the items whose tasks they may see.**
  They do not get an agent's proposal to archive aging Inbox items (opening it answers `Decision not
  found` too), even one made from a task of theirs about items of their own, because the items it
  names may be hidden from them. They do not get approvals, which may name a task but are refused to them everywhere (above), the
  items that name no task and are addressed to nobody in particular (join requests, budget and
  agent-error alerts, decisions and failed runs of no task), a review the core marks stalled, a blocker holding up other tasks, the blocker named on a blocked task's request
  to unblock it, or the Inbox history page. Nor do they get the Inbox page's Decided and Expired
  sections, which list the company's decisions through `GET /companies/:companyId/decisions`, refused
  to them (above). The core reads their whole feed for every Inbox request,
  every open decision included (a page of anyone else's feed reads the latest 500), so how long the
  Inbox takes to load grows with the hidden items too, and so does archiving or snoozing a card,
  which reads their whole feed as well. The Inbox page's run history panel shows the core's error
  state to them (the route gate refuses it, above).
- **Residual: company-wide pages show an error state.** Activity, Approvals, Costs, Execution
  workspaces, Timeline and run telemetry show the core's error state to a restricted person rather
  than being hidden. The agent-action audit (`audit:view_agent_actions`) and the tool
  audit (`tools:view_audit`) are refused to them too (the core answers 403), though operators hold
  both by default: one lists agent actions with the task's title and a comment excerpt, the other
  every tool call's argument and result summaries. From core 2026.1117.0 the core asks
  `connections:audit` first for the tool audit, a connection's activity, a run's tool decisions and a
  chat channel's activity (`GET /chat-endpoints/:endpointId/activity`, open to every member, with its
  deliveries and publications and their task links), and checks the `tools:view_audit` grant behind
  it without asking the decision; KyoubeAI refuses `connections:audit` to a restricted person as
  company scope for every operation but one: a run's tool decisions
  (`GET /companies/:companyId/tools/runs/:runId/decisions`, the operation the core declares in the
  decision's resource), which the route gate has already judged by the run's tasks (below). The same goes for agent commentary (`commentary:view`, which every role holds by
  default, viewers included): `GET /companies/:companyId/agent-commentary` and `/:id`, new reads in
  core 2026.1117.0, list agents' commentary with its task's identifier and title and the first 280
  characters of its text, filtered only by the core's own private-task condition, so a restricted
  person gets the core's 403 on the Commentary page.

  The route gate answers 403 on reads that any member, viewers included, could make before:
  - the Inbox history page, which lists resolved decisions and questions with their tasks' titles;
  - the Inbox's run history (failed and waiting runs with their tasks' titles), which the Inbox
    page reads (new in core 2026.1207.0);
  - the assigned-work invariant, a count of stalled assigned tasks with a sample of their
    identifiers (new in core 2026.1207.0, a diagnostic the web app does not read);
  - the company's list of agent decisions and its counts, which show every decision's body, options
    and target tasks;
  - every chat endpoint page (the endpoint, its setup, test status, resources, principals,
    conversations, activity, publication status and GitHub pages), which show chat-linked
    conversations and tasks. The list of chat endpoints stays open;
  - the Grok binding page, which shows the Grok agent's current task's identifier and title;
  - the Artifacts page and an agent's artifacts list, which list every task's agent documents, work
    products and attachments with the task's title;
  - the tool action requests, each with its task's id and its full arguments;
  - a tool connection's activity, with each tool call's summaries and its task's title;
  - every case page (the case, its events, documents, revisions, annotations and handoffs), which
    show linked tasks' identifiers, titles and statuses. The core's Cases are experimental and off by
    default. Core 2026.1117.0 has no pipelines;
  - the decision-training list and its export, which carry each example's full snapshot of its task;
  - the company's list of feedback traces;
  - member profile pages, their own included: a profile lists the tasks the member was last involved
    in and their latest activity, which the core does not filter for need-to-know (the account menu's
    profile link shows "User profile not found for this organization.");
  - the decision receipts of their own conversation with an agent (resolved decisions with their
    titles, chosen options and origin tasks), which the core picks without need-to-know. The
    decisions themselves stay reachable in the Inbox and at `/decisions/:decisionId`, judged by their
    tasks;
  - Routines: the Routines page, a project's routines and every routine's page, and with them
    creating, changing or running a routine and changing its triggers, a built-in agent's routines
    included (running one, or turning its schedule on or off). Every routine is refused,
    those of projects they see included;
  - status cards (experimental, off by default): the company's cards and every card, whose summaries
    can name hidden tasks, and with them creating, changing, refreshing or deleting a card;
  - summaries (experimental, off by default): every project's and workspace's generated summary, a
    hidden project's included, with writing or generating one;
  - Responsibilities (core 2026.1207.0, experimental, off by default): the company's
    responsibilities, areas and dashboard, every responsibility's page (its tasks, runs, metrics,
    status report and summary), filing a task under one, and a task's responsibility proposals and
    automation conversation, their own tasks' included;
  - an agent's runtime state and task sessions on its page, the assigned agent's provider rate limits
    on a task's page, and resetting an agent's session, for their own tasks too. The core asks
    `agents:create` for them, which an operator holds only when an owner gives it and a viewer does
    not hold;
  - sending email from a task, their own tasks included;
  - on the Skills page, browsing project folders and scanning project workspaces for skills, their
    own projects included;
  - installing a team from the catalogue, and previewing the install;
  - agents' secret proposals: the list and approving or rejecting one, their own tasks' included;
  - where a secret is used (its usage), which names the projects, routines and agents it is bound
    to, hidden ones included;
  - accounting (the ledger's health and inspection, invoices and cost adjustments), as the Costs
    pages already were;
  - a skill's test runs, the list and every run's page, a run whose harness task they may see
    included, which show their harness tasks' documents, attachments, work products and outputs, and
    cancelling or deleting any run: the same 403 whichever run is named;
  - an environment's leases (`GET /environments/:environmentId/leases`), whatever the environment.
    Each lease carries its run's workspace: the project, its folder, repository and ref, a branch
    named after the task's identifier and title, and the setup command. An environment belongs to the
    instance, so its list holds every company's leases and the gate cannot sort them; a person
    restricted in any of their companies gets the 403. One lease
    (`GET /environment-leases/:leaseId`) answers `Environment lease not found` when its task is hidden
    from them or it has no task; a lease of a task they may see opens as before. The UI reads neither.

  It also answers 403 to an operator's changes to the company's observability export (saving,
  removing or testing it), which send every agent run's telemetry elsewhere. The settings page still
  opens and offers to save, and saving is refused. It answers 403 to a company export and its
  preview, which carry every task. And it answers 403 to every change under a chat
  endpoint: setting it up, finishing or testing it (the Slack test message included), changing its
  resources, GitHub settings, repositories or principal links, linking one's own GitHub identity to
  it, replaying its deliveries or publications, resolving its publications or actions, and
  publishing a task's comment to a chat conversation. The core lets any member publish a comment
  and see its body in the answer. A company import into their company, or its preview, is refused
  with a 403 too, in every form (the safe import routes, the upload and the chunked transfer). Creating an endpoint, the list of endpoints and chat identity
  links (`/chat-identity-links/…`) are not under the path and stay as the core has them. And it
  answers 403 to the headless API's channels, scheduled messages, event stream, queue claims, batch
  task creation and headless task list (core 2026.1207.0), which the web app does not use, and to its
  task actions, for their own tasks too. Of those the web app uses one: changing a task's key-value
  labels on the task page, which is refused to them; the page shows the refusal's message.

  The Apps review queue ("Ask first") reads those action requests, so a restricted person cannot
  allow or decline a tool action there, including one for their own task. They can still act on
  their own task's request from that task's thread, which carries its id.

  A run's tool decisions (the run panel) answer `Run not found` when a task the run worked for is
  hidden from them, and open as before for runs of tasks they may see. One agent decision (opening
  it, deciding, dismissing or cancelling it) answers `Decision not found` when it comes from or acts
  on a task hidden from them, and opens as before otherwise. One feedback trace and its bundle answer
  `Feedback trace not found` when its task is hidden from them. Answering a run's runtime request (an
  approval or a question its agent waits on) answers `Heartbeat run not found` when a task the run
  worked for is hidden from them.

  Decision queues are not refused: the core lists and counts a queue's items only where the person
  may read the item's source. A restricted person sees the items of tasks they may see, and agents'
  error alerts, which their Inbox leaves out. For an agent's decision the core reads only its origin
  task, so a queue can still list the id of a decision aimed at a hidden task (the item carries its
  kind and id and who added it, no content). The route gate does not judge that list
  (`GET /companies/:companyId/decision-queues/:key/items` names no item); the core's filter is what
  holds it. Triaging, keeping, archiving or reviving such a decision,
  or adding it to or removing it from a queue, answers `Attention source not found`.
- **Residual: agents are visible.** A restricted person sees every agent by name, role and status.
- **Residual: a person can reach hidden work through an agent with shell access.** An agent's shell
  reaches every project folder and the database, so a restricted person who can give such an agent a
  task can ask it to read hidden work. Need-to-know covers people through the UI and API, and agents
  through the API only. In a need-to-know company the Terminal's allowed roles must stay owner and
  admin (its default).
- **Residual: hidden ids and identifiers reach a restricted person.** Task identifiers are sequential
  (`PREFIX-17`), so they can be counted and guessed, and hidden task ids arrive in live-event payloads
  and in a visible task's parent and ancestor links. The route gate is what stops their use: a route
  addressed by a hidden task or project answers the core's 404, the same answer as for one that does
  not exist. These answers carry the ids of hidden tasks or runs and nothing else of them: a
  secret's access events (`GET /secrets/:secretId/access-events`, each read of the secret with the
  task and run it was read for and its consumer: an agent, a project, a routine, an environment, a
  tool connection or a plugin, by id), the built-in agents' states (`GET /companies/:companyId/built-in-agents`
  and `…/:key/status`, with the id and identifier of the task that holds an agent's pending update)
  and a Muse qualification's evidence
  (`GET /companies/:companyId/agents/:agentId/muse-binding/qualification`, its assignment samples
  with their run and task ids).
- **Residual: an execution workspace's write routes are not gated.** An operator who has the id of
  the execution workspace of a task hidden from them can start or stop its services, run a runtime
  command, reconcile its branch, hand off a login or patch it through `/execution-workspaces/:id/…`,
  which check only membership, `runtime:manage` and the core's own private-workspace check
  (`assertWorkspacePrivacy` in `routes/execution-workspaces.js`). That check refuses the workspace of
  a core-private task or project the person may not read; it knows nothing of need-to-know. The
  routes that list or show execution workspaces refuse a restricted person, but such an id can still
  reach them: a live event about a workspace carries it.
- **Known gap: a task can be bound to another task's execution workspace.** A task can be bound to
  an execution workspace that was created for another task: by a person allowed to select that
  workspace (creating the task with it, or `PUT /issues/:id/workspace`, which ask whether that person
  may read the task the workspace was created for and every task bound to it,
  `assertExecutionWorkspaceRecordAccess` in `services/task-workspace-access.js`), by an agent, or,
  when the instance's isolated-workspaces experiment is on, by anyone who may edit the task and knows
  the workspace's id (`PATCH /issues/:id` with `executionWorkspaceId`, which checks only that the
  workspace is in the task's company: `assertValidExecutionWorkspace` in `services/issues.js` and
  `prepareTaskWorkspaceUpdate` in `services/execution-workspaces.js`). Everyone who can read the
  bound task then sees that workspace's details on it (`currentExecutionWorkspace` in
  `GET /issues/:id` and `GET /issues/:id/heartbeat-context`, `routes/issues.js`) and on the lease of
  its run. In KyoubeAI's default managed project folder those details name the other task by its id
  only (`sourceIssueId`, with no branch and the project's folder); in the git-worktree modes they
  also carry the branch and folder named from that task's identifier and title, and the repository
  URL. Need-to-know does not judge it. The core's own view of a task's workspace
  (`GET /issues/:id/workspace`) already refuses a person who may not read the task the workspace was
  created for and every task bound to it.
- **Known gap in the core: every company's environment leases reach a member of any company.** In
  core 2026.1117.0 an environment belongs to the instance, and any member of any company on it can
  read every company's leases: an environment's list (`GET /environments/:environmentId/leases`)
  and one lease by id (`GET /environment-leases/:leaseId`, `routes/environments.js`, which check
  only that the person belongs to some company, `assertBoardOrgAccess`). Each lease carries its
  run's workspace: the repository URL and ref, the folder, the provision command and a branch named
  from the task's identifier and title. Need-to-know refuses them only to the people it restricts
  (above), and judges a person only in their own companies, so on an instance with more than one
  company the members of the other companies read them: an environment's list unless need-to-know
  restricts them in a company of theirs, and one lease by id whatever their role.
- **Residual: a decision can name a hidden project in a task it would create.** An agent decision's
  option with a `create_issue` effect carries a draft (title, description, parent and project) that
  `decision_target_issues` does not record for the project, so the route gate and the Inbox judge the
  decision by its origin and target tasks only. A restricted person who may see those reads the
  hidden project's id and the draft, and deciding creates the task in that project when the draft
  names no assignee: the core then checks only that the person may act directly
  (`services/decisions.js`, `boardCanActDirectly`), not where the task goes. With an assignee the
  core asks `tasks:assign` on the project, which need-to-know refuses. The person cannot read the
  task afterwards.
- **Residual: a restricted person can confirm that a hidden task, project, decision, feedback trace,
  environment lease or run exists.** One
  who already holds its id (ids reach them in live events), or tries a task identifier, which is
  sequential, can tell it from a missing one, and learns nothing of it: the route gate answers the
  core's not-found before the route runs, so a request the core answers otherwise for any id (an
  invalid body, a sub-path or method with no route, or a route that words a missing task otherwise
  or answers it empty, as a task's workspace, browsers, tree holds, child tasks, conversation pages
  and email thread do) tells the two apart. So does the gate's 403 for a row of a feature refused
  whole (an approval, a routine), where the core answers 404 for an id of none.
- **Residual: writes into hidden places through a `suggest_tasks` card or `PATCH /issues/:id`.** With
  the route gate, a card on a hidden task cannot be reached. A card the person authors on their own task
  can still name hidden parents or projects, and accepting it creates tasks there: the person can write
  into a hidden place, not read it. A person may also move a task they can see into a hidden project, or
  under a hidden parent, through `PATCH /issues/:id`, because the mutate check judges the task alone.
- **Residual: an app's tasks are filtered by the plugin, with gaps.** `kyoube.tasks.list`,
  `kyoube.tasks.get` and `kyoube.tasks.cancel` in an app (the `apps.task_list`, `apps.task_get` and
  `apps.task_cancel` actions of `kyoube.apps`; `kyoube.tasks.watch` polls `apps.task_get`), and the
  assistant tools `apps_task_list`, `apps_task_get` and `apps_task_cancel`, answer a restricted person
  only about the tasks the core's rule lets them read (they made it, are assigned it, answer for it or
  talk in it, its project is in one of their groups, or the same holds for a task above it; an app's
  task starts with no project), decided from the policy files the core reads. A task they may not
  read answers the same `not_found` as an id no task has, to a read and a cancel alike. A read of a
  task whose reading could not be decided, because the host failed to read it or a task above it,
  answers `not_found` too, and so does a cancel of one they did not start; in the list, such a
  failure before the 50th task they may read answers the whole list empty. Cancelling a task they may
  read but did not start stays `forbidden`. The list is the newest 50 of the tasks they may read,
  chosen from every task the app started, so it takes longer the more tasks are hidden from them.
  When their company's policy cannot be read, everyone but owners and admins is answered
  `provider_unavailable` to a read or the list, to try again (the assistant sees its generic internal
  error); when their role cannot be read in a need-to-know company, everyone is, owners and admins
  too. Either way that answer is the same for every id and comes before any task is looked up. A
  cancel looks the task up first: an id no task has is `not_found`, and so, then, is a task someone
  else started. Left open: as in Files and notify, the check knows
  company roles only (an instance admin whose company role is operator or viewer is restricted here)
  and reads them from a 30-second cache. And the "this app already has 25 open tasks" refusal counts
  everyone's open tasks, so a person who may start tasks from an app can learn how many open tasks
  others have there: a count up to 25, never content, and each probe is a real, audited task.
- **Residual: a third-party plugin decides what its routes answer.** A plugin installed from outside
  KyoubeAI that reads tasks through the host and answers them to a person shows a restricted person
  hidden tasks unless it checks the policy itself. Install only plugins you trust with every task.
- **Residual: switching the groups plugin off leaves the policy in force.** If `kyoube.apps` is
  disabled, the last written policy files stay and the core keeps enforcing them. To lift need-to-know
  without the plugin, delete `/kyoubeai/kyoube/visibility/index.json`, then restart or wait two seconds.
- **Residual: Files and notify know company roles only.** An instance admin whose company role is
  operator or viewer is restricted in those two plugins, though not in the core. This fails closed.
- **Residual: Studio's worker trusts a client-supplied user id for what it still serves.** The agent
  and access data it returns is visible to every member. Task data no longer goes through it. A running
  agent whose task is hidden shows "Working" in the roster but "Not working" on its profile for a
  restricted person, and the Workspace page's projects count is company-wide.
- **Residual: `local_trusted` mode.** The board socket's actor is then the literal "board", so its live
  events are stripped in a need-to-know company. KyoubeAI runs authenticated mode.

## Apps

An app is one HTML document written by an agent and reviewed by whoever publishes it. It runs in an
iframe with `sandbox="allow-scripts allow-forms allow-modals allow-downloads"` (no `allow-same-origin`, so an opaque
origin: no cookies, no storage, no host DOM) under an injected `Content-Security-Policy` of
`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:;
font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'`. Data reaches it only through
a `postMessage` bridge that re-authorises every call under **the viewer's own identity** and against
the published manifest's declared tables, so an app can never do more than the person using it could do
on the Data page.

Each mount also has a **call budget** (60 requests per rolling 10 seconds, of which at most 5 may be
toasts; every non-handshake request counts, including one the host refuses as invalid — a message
that is not a well-formed request, or carries the wrong nonce, is dropped without being charged).
Eight residuals are known and accepted, documented in full in `docs/apps.md`:

- **DNS prefetch and preconnect are not governed by CSP.** `<link rel="dns-prefetch">` /
  `<link rel="preconnect">` ask the browser to resolve a hostname and open a socket, not to fetch a
  resource, and no CSP directive covers them. This is a one-way, low-bandwidth channel — nothing is
  fetched, no response is readable, and `connect-src 'none'` still blocks every actual request — so it
  can leak a fact (via a hostname), not a table. Forbidden by the authoring rules; every version's
  source is stored and reviewable.
- **An app can navigate its own frame, and briefly keeps the same `WindowProxy`.** Neither a sandbox
  token nor a CSP directive stops a frame assigning `location`. Two independent mechanisms close this:
  the runner counts loads and kills the app on the second, and every message must carry the per-mount
  handshake nonce the runner inlined ahead of the SDK — 16 random bytes written into the document
  immediately ahead of the injected `window.kyoube` SDK, before any app-authored byte is parsed — which
  the SDK removes from both `window` and the DOM as it installs, so app code never reads it back and a
  document that merely arrives by navigation cannot know it. Nor can app code read it off the SDK's own
  traffic: the SDK binds `window.parent` at install, before any app byte is parsed, so assigning over
  that property afterwards intercepts nothing (ruling P4-R37). What an app in the frame holds
  regardless is the context it asked for through its own `kyoube.ready()`, and the choice of URL it
  navigates itself to — a cooperating app needs no nonce for either. Three attempts without the nonce
  stop the app. The viewer's context is released
  only in answer to a message carrying that nonce, never on a frame load, so a document arriving by
  navigation alone is told nothing about the company, the viewer or the app. The residual is that the
  *navigation itself* still happens, so a URL an app navigates to is a URL the browser requests; it
  carries no host credentials (opaque origin, no cookies, no storage) and gets nothing back that the
  app can read.
- **An app can save a file without the download checks.** `allow-downloads` is on the sandbox so apps
  can export files. `kyoube.ui.download` is checked on the host page (an allowlist of data and
  document types, 25 MB, a cleaned name, 3 per 10 seconds, a Save bar when the viewer did not just
  click). The frame can still save a file by itself with `<a download>`, skipping those checks. The
  file goes only to the viewer's own disk and nothing is sent while the app runs (`connect-src
  'none'` is unchanged). But a file a browser can run, an `.html` or `.svg` saved this way, can send
  what it holds to a server once the viewer opens it from disk. That is a weaker form of the
  self-navigation residual above, since it needs the viewer to open the file. Forbidden by the
  authoring rules; every version's source is stored and reviewable.
- **An app can open a link, and the address can carry data.** `kyoube.ui.openLink` asks the host
  page to open an `https` address, or an address of this KyoubeAI, in a new tab (`noopener noreferrer`);
  the sandbox still has no `allow-popups` and the frame cannot open anything itself. The host refuses
  every other scheme and any username or password, and allows 5 links per 10 seconds. It shows the
  viewer the address in full, with Open and Dismiss. Open does nothing until the bar has been there
  for a second, and a press in that time starts the second again, so that a double click meant for
  something else does not open it. Two kinds of address skip that, and only just
  after a click in the app (a click the host page saw itself in the last 6 seconds does not count): one
  whose host is in the published manifest's `links`, and, on this KyoubeAI, an uploaded file or one of
  the pages whose opening changes nothing by itself (apps, artifacts, data, goals, issues, projects) in
  the company the app runs in; an app's page starts that app, as opening it from Apps does. Every other address here is shown first, whatever `links` says, because opening one can
  act with the viewer's sign-in: the New agent page makes an agent from what its address holds, and the
  assistant sign-in at `/mcp/oauth/authorize` fetches an address given in its query. That goes by the
  address the viewer has open: this KyoubeAI under another name or port counts as another site. A person
  confirms each new entry of `links` at publish (`linksConfirmed`), and agents cannot publish or roll
  back to such a version. The residual: a declared site receives whatever the app puts in the address, including data its viewer
  can read (`*` makes that any website), and on a click that looked like something else. The check is
  on the address opened, not on where it ends up: a declared site, or a page here that redirects, can
  send the browser on. Every version's source is stored and reviewable.
- **An app can open a WebRTC connection.** `connect-src 'none'` does not govern WebRTC, and the CSP
  directive meant for it, `webrtc 'block'`, is not implemented by the browsers we can test: Chrome 152
  answers "Unrecognized Content-Security-Policy directive 'webrtc'" and a sandboxed app under the
  directive still builds a peer connection, a data channel and an offer. So `APP_CSP` does not carry
  it. An app that means to leak what it was given can therefore send it to a STUN or TURN server of
  its choosing, which is a way out for the data the app holds (the same data it could put in a URL it
  navigates itself to). It has no host credentials (opaque origin) and reads nothing from the host.
  Every version's source is stored and reviewable. `scripts/browser-check.mjs` probes this on every run and fails when a browser starts enforcing the
  directive while `APP_CSP` lacks it, so the day it can be closed it will be flagged.
- **`sql_select` allows a schema-qualified `OPERATOR(schema.op)`** — see the Data section above.
- **The validator alone guards the catalog in `sql_select`.** A statement that got past it would
  stay in its company's rows (the reader role holds it there), but could read the catalog: which
  companies exist, their table and column names, select choices, row counts, sizes and activity
  counters, role, schema and database names, other sessions' user and application names and the
  server's settings. Without the start step it could also wait, lock, notify, write WAL messages and
  end the company's other `sql_select` sessions. The validator is a positive definition tested
  against Postgres, not a proof: five reviews of 1.19.0 each found a way past it, and the reader
  role kept each to the company's rows. Since then Postgres's own analysis of each statement is
  judged before it runs, so such a statement would have to get past that as well; see the Data
  section above.
- **`viewer.name` is always empty in v1** — the host gives an app the viewer's id, not their display
  name (see `docs/apps.md`), so an app cannot greet a viewer by name.

## Connections

Connections (`docs/connections.md`) let a Kyoube App or an agent call an outside service with a key
the company stores. The plugin worker makes every call; the app's frame keeps `connect-src 'none'`.

- **The key stays in the worker.** It is a company secret an admin picks in the plugin settings. The
  worker resolves it (cached 60 seconds) and adds it to the outgoing request only. It is never sent
  to the frame or an agent, never in a response, an error message, the audit or the activity log.
  Response headers are cut to an allow-list (`content-type`, `content-length`, `etag`,
  `last-modified`, `location`, `retry-after`, `x-request-id`, `x-ratelimit-*`), so a service that
  echoes the key or sets a cookie cannot hand it back.
- **A call cannot be redirected.** The caller cannot change the scheme, host or port. The path is
  joined to the base URL as text and refused when it holds an absolute URL, a leading slash or
  backslash, `//`, a dot segment in any form (encoded, double-encoded, full-width, or a server-
  normalised one such as `..;`), raw non-ASCII characters, a leftover `%` or a control character.
  The caller may set only six request headers, never `authorization`, `cookie`, `host` or the
  connection's own header. The core refuses private and reserved addresses, pins the connection to
  the resolved address and never follows a redirect, so a 3xx is returned as it is. A base URL must
  be `https`.
- **Calls run as the caller.** An app's viewer needs data level `read` for a GET and `write` for the
  rest, the manifest must declare the connection, and the connection's own methods apply; each can
  only narrow. Groups decide who opens the app. An agent needs a per-connection grant from an owner
  or admin (read fresh by role, default `none`), a grant never widens the connection, and the
  guardrail can hold an agent's non-GET call for a person's confirmation. The confirmation covers
  connection, method, path, query and body, so it cannot be swapped for another call.
- **A person decides what an app may reach.** A version that adds a connection, or widens one from
  `read` to `read-write`, must be published by a person who sees the host, auth style and methods and
  confirms (`connectionsConfirmed`). Agents cannot publish or roll back to such a version.
- **Every call is audited without contents.** One `kyoube_meta.audit` row per call: connection,
  method, path without the query, status, duration, response size and how it was called. Never
  request or response bodies, query values, headers or the secret. Agent calls also go to the
  activity log. If the audit row for a completed write cannot be saved, the response is still
  returned and the failure is logged on the server; a GET fails instead, so a read is not released
  unrecorded.
- **Limits.** 20 connections per company, 10 per app, 1 MiB request body, 2 MiB text response, 25
  seconds per call, 30 calls per 10 seconds per running app (inside the 60-request budget).
- **Residual: data can leave the company.** A published app can send data its viewer can read to a
  service it declared, and an agent with a grant can do the same within its grant. A read-only
  connection limits changes at the other end, not what a GET's query string can carry. The controls
  are the publish confirmation, explicit agent grants, the guardrail and the audit. Give a connection
  the narrowest methods and a key scoped at the service to what the apps need.
- **Residual: the service sees the company's key and the data sent.** Anything a service does with a
  request is outside KyoubeAI.
- **Residual: text only.** Binary responses are not supported and come back garbled or `too_large`.
  A service that returns secrets in a body can show them to the caller that asked, which is why
  access is narrow.

## App tasks

App tasks (`docs/app-tasks.md`) let a Kyoube App hand work to a company agent. The agent receives the
task as a normal task and acts with its own access.

- **No new authority.** The task is created as the person using the app, after the same assignment
  decision the core makes for that person (`previewAssignment`), so a protected agent still needs a
  `tasks:assign` grant, even for an owner or admin. The agent works under its own data grant, with the
  guardrail and the audit applying to its writes. Only people start or cancel tasks; agents cannot.
- **A person decides what an app may ask.** A version that adds a template or changes any part of one
  must be published by a person who sees the agent, the exact title and instructions, the table and
  fields and the inputs (`tasksConfirmed`). Agents cannot publish or roll back to such a version. A
  published version keeps the agent ids it was published with, written in the same transaction as the
  publish, so a rename cannot redirect a template; names are looked up only when a template is added
  or changed, or when the agent it reaches would change, which also needs a person. A rollback to a
  version with the same text but another agent, or a publish over a version with no agent recorded,
  is held to the same rule.
- **Prompt injection from Data.** Row values and inputs reach the agent in one labelled JSON block
  inside a `json` fence. Values are JSON-encoded, each cut to 2,000 characters, the block to 16,000
  (`"_cut": true` when anything was cut), and any run of three or more backticks is broken up, so a
  value cannot close the fence or add a heading. Inputs are typed and short. Row values also reach the
  title and instructions through `{{row.x}}` placeholders, flattened to one line (every line break,
  U+2028 and U+2029 included), with braces removed, fence runs broken and cut to 200 characters.
  Outside the data block the agent reads only text a person confirmed (the template's title and
  instructions and the fixed sections), the app's slug, version and template key, and those placeholder
  copies; the app's display name, which an agent can change, is not sent. Template authors should put
  row placeholders in the middle of a sentence. Residual: a placeholder copy is still up to 200
  characters of row text in the instructions.
- **Data shared with the agent** is the declared fields of one row the person can read, and typed
  inputs. The instructions are fixed text a person confirmed.
- **Residual: a row value can still try to persuade the agent.** A hostile value inside the data block
  can ask the agent to do something else. The agent is told to treat the block as data, and its own
  data access and the guardrail bound the damage; nothing stops an agent from writing outside the
  named fields except its instructions.
- **Residual: cancel is not a stop.** The core cannot stop a run already in progress; a cancelled
  task's agent may still write before it ends (`runMayContinue`). If recording the cancel fails, the
  task is already cancelled although the app saw an error.
- **The result is untrusted text.** The agent's reply reaches the app as plain text of at most 20,000
  characters; an app must show it with `textContent`.
- **Spam.** 10 starts a minute per person per app, 25 open tasks per app, 5 `tasks.start` per 10
  seconds per frame, 10 watches per frame, and the core's own budget checks on wake-ups. A start for a
  paused agent is refused; one whose wake-up the core refuses is cancelled at once (audited as
  `app_task_cancel` with `reason: "wake_refused"`), so refused work never sits in the agent's queue.
- **Every start and cancel is audited without contents** (`app_task_start`, `app_task_cancel`: app,
  version, template, agent and task id; never row values or inputs). The core's activity log records
  the person and the plugin on creation.

## Files

The **Files** tab on a project page lets company members browse and change the project's working
folder — the configured workspace, or the managed folder the core creates for the project under
`/kyoubeai/instances/default/projects/<companyId>/<projectId>/` — which is the folder the project's
agents run in. It is deliberately a narrow surface: one folder per project, chosen by the core (the
plugin asks the host for the project's effective local folder through `ctx.projects.getPrimaryWorkspace`
and never derives or accepts a path from the browser), for people who can already open that project.

**Who may use it.** Every action — reads included — is a host-authenticated `performAction` call, so
the caller's identity is the actor the core supplies, never a client-supplied id, and it must be a
signed-in user (agents are refused; they have the folder already). The user's company role is checked
against the plugin's `readRoles` (default: every role) or `writeRoles` (default: every role but
`viewer`) under **Settings → System plugins → Kyoube Files**. Reads take the same 30-second membership cache as
the Data page; every mutation reads the members API afresh, so a demoted or removed member can browse
for at most 30 more seconds and can change nothing from the moment the change lands. Which folder is
the project's is remembered too, for less time: the core's answer to the plugin's two lookups of a
project's folders (its primary workspace, and the list of its workspaces) is kept for 3 seconds from
when it was asked, keyed by company and project alone, and shared by every request about that project
in that company, writes included; a lookup that failed is not kept. It holds what the core says the
folders are and nothing about any person: the role check, need-to-know and the folder's own checks
below still run on every request. So for up to 3 seconds after a project is deleted or its folder is
pointed elsewhere, its old folder still opens, for reading and for writing, to people who pass those
checks, in the Files tab and through the assistant connections' files tools alike. Project
visibility follows the company's visibility mode (`docs/groups.md`, "Visibility"): in an open company
it is company-wide, so the company role is the right unit, and in a need-to-know company the plugin
checks the same policy before it serves a folder, so a restricted person reaches only the projects of
their groups. The project
must be in the host's company scope: `getPrimaryWorkspace` answers `null` otherwise, and a
`params.companyId` that contradicts the host's scope is rejected as spoofing, exactly as in the other
two plugins.

**What it can reach.** Two invariants, both enforced in `WorkspaceFiles`
(`plugins/kyoube-files/src/fs-service.ts`) and covered by its tests:

1. *Nothing outside the project folder is ever touched.* A path is normalised before the disk is
   consulted (absolute paths, `..` segments, NUL bytes and backslashes are refused outright), and the
   *resolved* location of every parent directory is then checked against the folder's own resolved
   location — so a symbolic link that an agent, or a cloned repository, left inside the folder cannot
   lead a listing, a read or a write out of it.
2. *Symbolic links are never followed.* They are listed as links, may be renamed or deleted (which
   acts on the link, never its target), and are refused for read and write. Following one would let a
   link to, say, `/kyoubeai/.claude/.credentials.json` be read by anyone who can browse the project.

Within those bounds the plugin does what a file manager does: `.env` files, keys an agent wrote into
the folder, and `.git` internals are all visible and editable to anyone the role settings admit, the
same as they are to every agent that runs there. Keep secrets an agent needs in the core's Secrets, not
in the project folder, and keep `readRoles` no wider than the people who should see the project's work.

**Which folders it will not open.** The core lets anyone who may edit a project (any company member
but a viewer, and any of the company's agents) set its workspace's local folder to any text it likes,
so the plugin does not trust the folder. On every action, before touching the disk, it first requires a
plain absolute path: absolute, with no `.` or `..` segment and no empty segment except one trailing
slash. Only such a path means what it says: in `/var/run/../x` the system follows the link `/var/run`
first and then goes up from wherever it leads. The plugin then follows every link in the path, as the
system will. A folder whose links it cannot follow to the end is refused: more links in a row than
the system follows in one go (a cloned repository can hold such chains), a folder on the way it may
not look into, a file where a folder should be, or a link that leads nowhere. Otherwise it refuses
the folder if either the path as written or the folder it leads to is `/`, or is one of these or
inside one:

- `/proc`, `/sys`, `/dev`, `/etc` and `/run`: process memory and environment, devices, the system's
  configuration and mounted secrets;
- `/app` and `/opt/kyoube`, or a folder above them (`/opt`): the core's program, with the server
  code the build-time patches are in, and KyoubeAI's (the plugins, the visibility module, the
  `kyoube` CLI). The server's user owns the files in them, so a project folder there would let a
  person rewrite code the server runs at its next start;
- the KyoubeAI home (`/kyoubeai`, read from `kyoube/config.json`), or any folder above it;
- `<home>/kyoube`: the config with the database URL, and the keys;
- a hidden folder directly under the home (`.claude`, `.codex`, `.hermes`, `.ssh`, `.config`…): where
  the harnesses keep their credentials and transcripts;
- `<home>/instances`, the core's own folder. `instances/<id>/secrets/master.key` decrypts every secret
  the core stores, and the folder also holds the database, stored attachments, agents' workspaces and
  every project's managed folders. The one exception is the project's own folder,
  `<home>/instances/<id>/projects/<companyId>/<projectId>/…`, where the core puts that project's
  managed checkouts and their worktrees. Every other project's is refused, in this company or another.
  So in a need-to-know company, a restricted person who may edit a project they can see cannot reach
  the managed folder of a project hidden from them by pointing their project's folder at it.

The names under the home (`kyoube`, `instances`, `projects`) and the ids are compared without regard
to case, because a home kept on a macOS or Windows disk opens `Instances` as `instances`.

The folder the plugin then opens is the one the links led to, with no link left in it, and just
before opening it the plugin asks the disk again and refuses it unless it still resolves to itself,
so what was checked is what is opened.
The Files tab and the assistant connections' files tools answer `forbidden` without naming the
folder, and `kyoube doctor` warns for each project configured that way.

What this does not cover: the rule protects the places named above, not the whole file system. A
person who may edit a project can still point its folder at any other folder the server's user can
read or write, and the Files tab then opens it to everyone the role settings admit. That includes
another project's configured folder when it is not under `<home>/instances`: in a need-to-know
company, a hidden project's own folder outside the instance folder is not protected from a
restricted person who may edit another project. So who may edit projects matters, and `readRoles`
should be no wider than the people trusted with whatever a project's folder can reach. The check is
made on each action against the folder as the disk has it at that moment (which folder is the
project's may be up to 3 seconds old, as said above); a link put in place of the folder or
one of its parents in the instant between that last check and the action's own reads and writes is
not caught. Agents that run in a project's folder are not confined by this rule at all: it protects
people browsing, not the agent runtime (see [Trust zones](#trust-zones)).

**Limits.** The editor opens files up to `maxEditableKb` (1 MiB by default; larger files are download-
only, never truncated — a truncated file that was then saved would be a destroyed file), a single upload
is capped at `maxUploadMb` (5 MiB by default, clamped to 7 because the core's 10 MB JSON body limit is
the ceiling for a base64 payload), and a download at `maxDownloadMb` (25 MiB by default, clamped to
64). A save carries the modification time the file had when it was opened and is refused (`conflict`)
if the file changed since, so a person and an agent editing the same file cannot silently overwrite
each other; the person chooses to reload or overwrite.

**HTML preview.** An HTML file opens rendered, in an `<iframe sandbox="allow-scripts allow-forms
allow-modals">` (no `allow-same-origin`: an opaque origin with no cookies, no storage and no host DOM)
under the same policy the [Apps](#apps) runner injects — `default-src 'none'`, `connect-src 'none'`,
`form-action 'none'`, `base-uri 'none'`, inline script and style only, `data:`/`blob:` images — so a
page an agent wrote can run its own script but cannot reach the network, navigate the host, or read
anything the viewer can. Because the frame cannot fetch, the plugin inlines the stylesheets, scripts
and images the page references by *relative* path from the same project folder (through the same
authorised `files.read` action, so nothing the viewer could not open is inlined; at most 40 files, and
absolute URLs are left unresolved and therefore blocked). The preview shows nothing that the source
view would not, to the same person.

**The task panel.** The folder icon in the top bar is a `globalToolbarButton` slot, whose host
context carries only the company. The component reads the task reference from the URL and asks the
worker (`files.locate`) which project it belongs to — through `ctx.issues.get`, which answers `null`
for a task outside the company — and shows the icon only when the caller's role may browse. The
docked panel then goes through exactly the same actions and checks as the project tab.

**What is logged.** Every mutation writes one line to the company's activity log — the operation, the
path, the workspace and the user — and never file content. Reads are not logged. The line is written
after the change, as for a completed connection write: if it cannot be saved, the change is still
answered and the failure is logged on the server as a warning with the same fields.

## Assistant connections

Assistant connections (`docs/mcp.md`) let a person's own AI assistant (Claude, Claude Code, Codex,
OpenCode) work with their company over MCP. The server, its OAuth sign-in, the consent page, the
connection grants, the scope checks and the receipts are the core's. KyoubeAI changes them at build
time with the standing MCP connector patches in `docker/core-patches/patches.mjs` (the `mcp-*` entries
but `mcp-skill-review-needs-skills-create`, which is part of [Who sets up
agents](#who-sets-up-agents)): the endpoint is served at
`/mcp/kyoubeai` instead of `/mcp/paperclip`, the tools are renamed `kyoubeai_*` and titled, the two
generic tools (`kyoubeai_search_api`, `kyoubeai_call_api`) are removed from the list and refused by
the executor, and a bridge (`docker/core-patches/mcp-bridge.mjs`) adds the `kyoube.apps` table and app
tools and the `kyoube.files` project-file tools. The endpoint is always on: since core 2026.1202.0
the core has no switch for it, so an instance that must not take assistant calls blocks
`/mcp/kyoubeai` at its reverse proxy. Sign-in needs an `https://` public URL or localhost.

- **A call acts as the signed-in person, and only as them.** The bridge adds no authority of its own.
  It reads the tool list and runs a tool through the core's internal dispatch, as the connection's
  principal, so a Kyoube tool reaches `kyoube.apps` or `kyoube.files` as that person's board request.
  The plugin builds the actor from the host-authenticated `input.actor` only, and the company from the
  connection; `companyId` and `requestId` in the arguments are dropped.
- **Kyoube tools take the core's path.** A `kyoubeai_data_*`, `kyoubeai_apps_*` or `kyoubeai_files_*`
  call goes through the core's executor like the core's own tools: the token is re-checked
  (membership, pause, archive, expiry, revocation), the company must be the connection's,
  `paperclip:read` is needed for every call and `paperclip:write` or `paperclip:configure` for the
  write and configure tiers, and the core's viewers are refused writes. Only the endpoint at
  `/mcp/kyoubeai` looks tools up in the bridge; the Dot runner's `/mcp/runner` does not.
- **Then the person's own access decides.** For tables and apps, `kyoube.apps` runs the same tool
  definitions agents use, so `DataService` applies the person's data level (role, adjusted by groups)
  and `AppService` its visibility and publish checks. A connection's tier can only narrow what the person may do.
- **Project files.** `kyoube.files` serves its 8 tools over the same two routes (`mcp/tools`,
  `mcp/call`), as the signed-in person, with the checks of the Files tab: the company roles from the
  Files settings, a fresh role lookup for every write, and need-to-know project visibility. Paths stay
  inside the project folder, under the same containment as the tab (no `..`, no absolute paths, no
  symlinks followed). Only text comes back; a file that is not text, or is too large, is answered with
  a link to the Files tab instead. Each write is logged in the activity log like a write from the
  tab, without its content, and a refusal never carries a server path.
- **Agents are refused.** Both plugins' MCP routes (`GET /mcp/tools`, `POST /mcp/call`) are declared
  board-only, and refuse an agent actor again with 403 before doing anything.
- **Receipts and the activity log.** The core keeps a receipt per write and configure call, keyed by
  its `requestId` (a UUID): the same id with the same arguments replays the stored result, and with
  different arguments it is refused. Each such call writes an `mcp.tool_called` entry to the
  company's activity log with the tool name. Table changes are also audited in `kyoube_meta.audit` as
  they are from the Data page. Reads are not logged.
- **Errors do not leak.** A Kyoube refusal (a `DataError` below 500) comes back as
  `outcome: "rejected"` with its caller-safe message. Any other error is a 500. On a write or configure
  call the core reports it as `outcome: unknown`; on a read it returns its generic "rejected the
  operation (HTTP 500)" text. Either way the real error goes to the operator log only.
- **Residual: the person-only app gates.** Publishing or rolling back an app version that adds or
  changes decision sets, connections or task templates needs a person, and agents are refused. A call
  over an assistant connection counts as the person, so the assistant can send the
  `*Confirmed: true` flags itself. The only check between the model and that publish is the
  assistant's own tool-approval prompt. `docs/mcp.md` tells people this.
- **Residual: data leaves through the assistant.** Whatever the person can read, the assistant can
  read and send to its provider. That is the purpose of the feature; the connection's company, tier and
  revocation (`/assistant-connections`) are the controls.

## Studio

The Studio design is two parts. `docker/theme` adds a stylesheet, fonts and a short inline boot
script to the served UI at build time; the script only sets two attributes on `<html>` (a platform
hint for the ⌘K label and the layout flag) and makes no network requests. The `kyoube.studio` plugin
draws Home, the sidebar's Build group and Team roster, the agent profiles and the Workspace page. It
also holds the profile's two permission controls, described below.

**What it reads.** Tasks, pending approvals and a task's comments are read in the browser through the
core's board API with the signed-in person's session, the same calls the core's own pages make. The
core answers only what that person may see, so its visibility rules apply (see Groups,
"Visibility"): in a need-to-know company a restricted person sees their share of the roster and Home,
and no approvals. The worker serves the rest through the host-scoped `getData` bridge only: the
company's agents (name, title, icon, role, manager, capabilities text, status and lifecycle state,
last run, error reason, and monthly budget and spend), its projects (a count), its
members' roles, and an agent's harness and skill names (the skill keys from its adapter configuration;
no other configuration value leaves the worker). Agents are visible to every member, as in the core's
own team list. Studio has no agent tools, no jobs, no outbound network and no database credential. Its
capabilities are `agents.read`, `projects.read`, `access.members.read` and the UI slot registrations,
plus five for the permission controls below: `authorization.grants.read` and
`authorization.grants.write`, `plugin.state.read` and `plugin.state.write`, and `api.routes.register`.
It no longer holds `issues.read`, `issue.comments.read` or `approvals.read`. The one thing it writes
besides grants is its own plugin state, and the only secret it touches is the rules token (below),
which it reads to compare.

**The profile's actions.** The agent profile's **On duty** switch and **Assign task** form call the
core's documented board API from the browser as the signed-in person (`POST /api/agents/{id}/pause`
and `/resume`, `POST /api/companies/{companyId}/issues`), exactly as the core's own buttons do: the
core checks that person's access and applies its own side effects (pausing cancels the agent's active
run; the new task wakes the agent). Those two grant no one a power they did not already have.

**The profile's permission controls.** The **Can change agents** switch and the **Can ask other
agents** control run in the plugin worker, as the plugin and not as the person, so the worker does the
checking. Each action (`agent.change-access`, `agent.change-ask-level`) takes the company and the
person from the host's signed-in actor, never from its params, reads that person's role fresh from
the core's members list, and refuses anyone who is not a company owner or admin. It also refuses a
terminated agent and one waiting for approval, and the ask level refuses the core's built-in agents.
- **Can change agents** adds or removes the agent's `agents:configure` grant through the plugin SDK
  and keeps every other grant. The core's board API has no call for this.
- **Can ask other agents** sets which agents the agent may ask (`docs/agent-rules.md`, "Agent
  questions"). Studio keeps the levels in plugin state, company scope, key `ask-levels`: agent id to
  `none` or `any`. The default, its line, is never stored.
- `POST /ask-levels` returns a company's levels to `kyoube agent-rules`, which copies them into the
  agents' metadata. It is declared `auth: "board"`, which every signed-in person passes, so the
  worker refuses agents and answers 403 unless the request body's rules token matches or the caller
  is an owner or admin (the check described under Groups, "Sync routes"). It drops the entries of
  terminated and deleted agents as it reads.

**Which company.** The host puts the caller's authorized company into every bridge call and refuses a
call without one unless the caller is an instance admin, so a person only ever sees their own
company's figures. The Workspace page's owner/admin check (which cards to show) uses the user id the
page sends and is cosmetic only: the Terminal and Plugins pages it links to enforce their own access.
The profile also uses a user id the page sends to decide whether to enable the permission controls.
That is cosmetic only: the actions check the host's actor, as above.

**In the browser.** The only thing Studio stores is a per-company flag in `localStorage` recording
that the getting-started strip was dismissed. Agent characters are SVG generated from a fixed set of
shapes; an agent's name only picks among them and is never put into the markup.

## Push notifications

`kyoube.notify` sends Web Push from the instance to the push services of people's browsers (see
`docs/mobile.md`).

**Where it sends.** Only to a device's push endpoint, and only if the endpoint is `https://` on
`fcm.googleapis.com`, `*.push.apple.com`, `updates.push.services.mozilla.com` or `*.notify.windows.com`,
with no port and no credentials in the URL. The check runs when a device is added (`notify.subscribe`,
`parseSubscription` in `src/webpush/endpoints.ts`), and anything else is refused there. Stored device
records are written only through that action, so every stored endpoint has passed it; a send uses the
stored endpoint and does not check it again. This is what stops a crafted "subscription" from making
the server post to an address of someone's choosing. Browser keys that are not on the P-256 curve are
refused at the same point.

**How it sends.** The push goes out through Node's own `fetch` with redirects refused, not the host's
`ctx.http.fetch`. The SDK bridge turns a request body into a string and drops every other option, so it
cannot carry an encrypted binary body or refuse a redirect. The endpoint allowlist, applied when a device
is added, is therefore the only gate on where a push goes. The plugin's tests cover the allowlist and the
subscription checks; they do not re-check endpoints at send time, because the send path has no such check. The manifest does not declare `http.outbound`.

**What is in a notification.** An agent's name, a task identifier and title, or an approval's type and
name, and a question's title or a fixed label. Never comment text, a question's summary or body, or app
data, because a lock screen is visible to others. Only active company members are sent anything, and
checked on every send; viewers are not sent approvals.

**What the push services see.** That a notification was sent to a device, when, and its size. The
payload is encrypted (RFC 8291) to the device's own keys, so they cannot read it.

**The VAPID private key** lives in the plugin's state, inside the core database, so it is in backups of
it. Restoring someone else's backup changes the instance's keys; devices then need turning off and on
(`docs/mobile.md`, Troubleshooting).

**The test endpoint file.** For the smoke test only, the worker also accepts exactly the one URL named in
`/kyoubeai/kyoube/push-test-endpoint`, so a local receiver can prove a real push decrypts. Only
`scripts/smoke.sh` writes it. `kyoube doctor` fails a public instance that has the file and warns on a
private one.

## Telemetry

**Licensing is offline.** Licence keys are checked on the instance against public keys built into the
image (`packages/license`). Nothing is sent to KyoubeAI or any other server, and an instance needs no
internet connection to apply or keep a licence.

Two switches are set in two places, because one place is not enough. `docker/Dockerfile`'s runtime
stage sets `DO_NOT_TRACK=1` and `DISABLE_TELEMETRY=1` in the **container** environment, which covers
the core server, the `kyoube` CLI, and anything the entrypoint starts. A **Terminal** session
does not inherit that environment: `plugins/kyoube-terminal/src/spawn-env.ts` hands node-pty a
closed, explicitly built environment (that is what keeps database credentials and provider keys out
of a shell), so it sets the same two switches on every shell it spawns — which is where you install
and sign in to the harnesses. Both names are conventions rather than one product's switch. **This is
not a claim that the image is telemetry-free**: it bundles third-party software this project does not
build, and what follows says exactly which parts were verified and which were not. Neither switch
stops the core's upload of feedback votes; standing core patches do, as
[Feedback votes stay on the instance](#feedback-votes-stay-on-the-instance) below says.

| Component | Where it comes from | What is known |
|---|---|---|
| **Core** (server, CLI) | the base image | First-party telemetry, **opt-out and on by default**. Verified in upstream's source: `resolveTelemetryConfig` (`packages/shared/src/telemetry/config.ts`) returns `enabled: false` when `PAPERCLIP_TELEMETRY_DISABLED=1`, when `DO_NOT_TRACK=1`, on a CI runner, or when the config file says `telemetry.enabled: false`; with it disabled the client is never constructed. Otherwise it POSTs batches of named events to `https://telemetry.paperclip.ing/ingest` (with an AWS API Gateway fallback), carrying a random per-install `installId`, the version, and event dimensions; upstream's own contract forbids PII, prompts, file paths and secrets. **`DO_NOT_TRACK=1` is what this image sets, so it is off.** |
| **Claude Code** | the core image's copy (`/usr/local/bin/claude`) and any copy a user installs | Reads `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, then `DISABLE_TELEMETRY`, then `DO_NOT_TRACK`, and treats either of the last two as "no telemetry" — verified by inspecting an installed CLI binary (2.1.266), **not** the copy in the core image or a newer one a user installs. It also supports an opt-in OpenTelemetry exporter (`CLAUDE_CODE_ENABLE_TELEMETRY`), which this image does not set. What it sends *by default*, signed in, was not verified here. |
| **node-pty** | terminal plugin dependency | Spawns local processes; it has no network path of its own. |

Two more things an operator should know. The core image also carries Codex, OpenCode, Gemini CLI and
Kimi Code. The Harnesses dashboard lets instance admins opt into automatic npm updates to image
CLIs. The watcher downloads and runs third-party packages, including their install scripts, as
the same `node` user as agents. This grants them the same container trust as a Terminal installation.
It uses a fixed package list. **Follow core** avoids those downloads. Other than Codex, commands
installed under `/kyoubeai/.local` take precedence. They are third-party software this project
neither builds nor inspects; the two switches above are set for them like everything else, but
whether they honour them is not verified here. And telemetry is not the same thing as an agent's own
traffic: a harness you authenticate talks to its model provider by design, and no environment
variable changes that.

The one option deliberately left off is `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, which also
disables update checks. To opt in, set it on the `app` service in `docker-compose.override.yml`
(untracked, so `./update.sh` is not blocked by local edits), then run `docker compose up -d`:

```yaml
services:
  app:
    environment:
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1"
```

Set on the `app` service, it reaches the server and every agent run. It does not reach Terminal shells,
because the core starts plugin workers with a stripped environment; export it in `~/.profile` to cover
interactive `claude` sessions too.

The core facts above were read from an upstream checkout of `master` dated 2026-09-04; the
image pins a published release (`KYOUBE_CORE_VERSION`). They are the same code family, not a
byte-for-byte comparison against the image, so treat the `DO_NOT_TRACK` behaviour as verified for
that source and re-check it after a large upstream bump.

### Feedback votes stay on the instance

People can vote **Helpful** or **Needs work** on what an agent wrote: its messages in a task or in
the Conference Room (Board chat), or a document revision it made. The vote is saved on the instance.
The core can also upload it to its vendor. When the instance's sharing preference is "allowed", the
core queues the vote, and its delivery worker POSTs it, gzipped and with no credential, to
`https://telemetry.paperclip.ing/feedback-traces` (`PAPERCLIP_FEEDBACK_EXPORT_BACKEND_URL` only
changes the address). It does this right after the vote and then every five seconds until an upload
succeeds. The upload carries:
- the vote, the voter's user id, and the company's and task's ids;
- the task's identifier, title and the start of its description;
- the voted text, with up to three messages or document revisions either side of it;
- the agent's name, role, title, model and skills, and its instructions file (up to 8,000
  characters: the `AGENTS.md` that holds KyoubeAI's working rules);
- the run that wrote the voted text: its record, events and costs, its full log, and the harness's
  own session files (Claude Code's transcript and debug log, Codex's session, OpenCode's output).

The core redacts only text shaped like a secret, an email address or a phone number.
`DO_NOT_TRACK=1` turns off the core's telemetry client, not this upload. (Read in the core
2026.1117.0 image, `server/dist/services/feedback.js` and `feedback-share-client.js`.)

**Since 1.19.0 nothing is uploaded.** Three standing core patches (`feedback-share-off-*`, marker
`kyoube-feedback-share`) make the vote's one sharing decision "no", whatever the request or the
stored preference say. A vote is then saved locally with a metadata-only record, nothing is queued,
and no run context is gathered. The core's upload client is never built, whatever the export address
says, so a vote an earlier version queued is marked failed ("Feedback export backend is not
configured") the first time the server starts, without being sent. Its row is kept, and it is never
retried. The vote buttons never open the sharing dialog and never ask to share. The image also sets
`PAPERCLIP_SETTING_DEFAULTS` (`feedbackDataSharingPreference`: `not_allowed`) and hides the AI
feedback sharing setting (`PAPERCLIP_HIDDEN_SETTINGS`), so no page offers the choice. A preference
stored by an earlier version stays in the database and no longer does anything; the settings API
refuses to change it (`settings_operator_managed`). Voting itself works as before. Going back to
1.18 (`./update.sh --rollback`) brings that version's upload back. `kyoube doctor`'s
`feedback sharing` line fails when a marker is missing from the running server. It warns when this
instance had stored "allowed", or when the core's records show votes uploaded by an earlier version.

**Before 1.19.0, one click by a member could send agent run logs and transcripts out of the
instance.** In every release from 1.0.0 to 1.18.2 the preference started at "prompt". The first vote
anyone cast opened a dialog that, through the rebrand, said voted outputs would be "shared with
KyoubeAI Labs". It linked "our terms of service" to KyoubeAI's licence. KyoubeAI never received
anything. The first person to answer, any member but a viewer who could see the task, set the
preference for the whole instance, with no admin check. After "Always allow", every vote by anyone
was uploaded as above. The Conference Room (Board chat, an experimental page that is off by default)
opened the dialog on every vote, whatever the setting. An admin could later choose "Don't allow" in
Settings, but traces already queued were still sent. This was read in the twenty released images at
hand, 1.2.0 to 1.18.2 except 1.7.0 and 1.17.0. In each: the preference's starting value, the upload
client and its address, the material it gathers, the vote's sharing decision and the first-answer
rule, the dialog with its rebranded wording and the Conference Room's buttons, and the refusal of a
viewer's vote. Each one's `feedback.js` and `feedback-share-client.js` are byte for byte those of
the core it pins. 1.0.0, 1.1.0, 1.7.0 and 1.17.0 were not checked in an image. Each pins a
core read the same way (2026.916.1, 2026.1005.0 or 2026.1023.0, `KYOUBE_CORE_VERSION` in its
`docker/Dockerfile`), with the brand rules of a release next to it that was read and no core patch
that touches feedback.

What to do after updating: run `kyoube doctor`.
- If its `feedback sharing` line warns that the stored preference is "allowed", someone answered
  "Always allow". Every vote cast on that instance since then was uploaded with the material listed
  above.
- If it says at least a number of votes were uploaded, at least that many left the instance. The
  core stamps a trace with its upload time (`exported_at`) only when an upload succeeds and never
  clears it, so the count holds after a later vote on the same message. Deleting a task deletes its
  traces, so the count is a floor. This lists them by task and upload time:

  ```sh
  docker compose exec -T db psql -U kyoubeai -d kyoubeai -c \
    "SELECT issue_id, exported_at FROM feedback_exports WHERE exported_at IS NOT NULL ORDER BY exported_at"
  ```

  The core's own list of traces with status `sent` can miss some: a vote changed since the update
  turns its trace's status to local-only.

Treat what those runs held as disclosed to the upstream vendor, and rotate any secret, token or
password that appeared in them. The redaction catches only text that looks like one.

## Out of scope

- **The core itself.** Authentication, sessions, the board API, deployment modes, and the MCP tool
  gateway are upstream's responsibility (the build-time fixes in `docker/core-patches` are ours) —
  report a vulnerability there through
  [the upstream project's Security Policy](https://github.com/paperclipai/paperclip/security/advisories/new),
  and see its [`SECURITY.md`](https://github.com/paperclipai/paperclip/blob/main/SECURITY.md).
- **The host OS, Docker Engine, and the network the deployment runs on.** KyoubeAI assumes a
  reasonably maintained host; see [`docs/operations.md`](docs/operations.md) for resource limits and
  [`docs/upgrading.md`](docs/upgrading.md) for keeping the image current.
- **A deployment exposed to the public internet without TLS.** `kyoube doctor` warns
  (check `exposure`) when `KYOUBE_DEPLOYMENT_EXPOSURE=public` and `KYOUBE_PUBLIC_URL` is not an
  `https://` address; putting TLS in front of a public deployment is the operator's responsibility.

## Secrets and rotation

Secrets live in `.env` (`BETTER_AUTH_SECRET`, `POSTGRES_PASSWORD`, `KYOUBE_DB_PASSWORD`, provider API
keys) and on the `kyoubeai-home` volume (the board API key at `kyoube/board-key.json`, the agent rules
token at `kyoube/rules-token`, and every agent harness's own login under `.claude`, `.codex`, `.pi`, `.hermes` and wherever a harness you install keeps
its own, plus what installers leave in `.local`, `.kyoube` and `.cache`). **A backup contains all of it except
the download caches** — `scripts/backup.sh` dumps both databases and archives the home volume without
`.cache` and `.npm` — so store and transmit a backup directory with the same care as `.env` itself.

See [`docs/operations.md`](docs/operations.md#rotating-the-board-api-key) for rotating the board API
key, [`docs/operations.md#resetting-harness-credentials`](docs/operations.md#resetting-harness-credentials)
for resetting an agent harness's login, and
[`docs/operations.md#restore`](docs/operations.md#restore) for how `KYOUBE_DB_PASSWORD` is re-applied to
the `kyoube` role from the deployment's own secret (never from the backup) when restoring onto a fresh
cluster.
