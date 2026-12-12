# User groups

Groups decide which people may use which agents and apps, and at what data level. They are a
licensed feature (see [Licence](#licence)). Owners and admins manage them under
**Company Settings → Groups**.

## What groups do

A group has four things:

- **People:** company members.
- **Agents:** people outside the group cannot give these agents work or chat with them.
- **Apps:** people outside the group cannot see or open these apps.
- **A data level (optional):** `read`, `write` or `schema`. It sets what the group's members may do
  on the Data page and in apps.

A person can be in several groups. They get everything any of their groups gives them.

A suspended or pending member keeps their groups, so a lowered data level still applies when they
are active again. Someone removed from the company (archived) loses their group memberships within
about a minute.

## Open by default

An agent or app that is in no group is open to everyone, as it was before groups. Upgrading changes
nothing until someone creates a group.

This works in both directions. Deleting a group, or taking an agent or app out of its last group,
makes it open to everyone. The Groups page warns you first, naming what becomes open: "This makes
Support Bot, Refunds usable by everyone. Continue?"

A group with agents but no members leaves those agents to owners and admins only.

## Owners and admins

Owners and admins are never restricted by a group. They see every app, may give work to every agent,
and always have the `schema` data level. A group cannot lock out the people who manage groups.

They also keep data-access administration by role: agent data grants, company data settings and
typed-decision settings. A group's `schema` level lets its members change tables and publish apps. It
never lets them decide who else gets access.

## Operators

An operator gives agents work, invites people, uses tools, and reads the tool and agent-action audit
and agents' commentary. From KyoubeAI 1.21 they hold six permissions: `users:invite`,
`tasks:assign`, `tools:use`, `tools:view_audit`, `audit:view_agent_actions` and `commentary:view`
(a restricted operator in a need-to-know company is refused the two audits and the Commentary page;
see [Visibility](#visibility)). Joining approvals and member permissions stay with owners and admins,
and an operator cannot invite an admin or an owner. As in the core, a membership role of `member`,
an empty role or a role the core does not know is an operator.

Owners and admins set agents up; operators do not. Since KyoubeAI 1.15 (core 2026.1023.0) the core
gives operators eight more permissions, which set an agent up: `agents:create`, `agents:configure`,
`skills:create`, `environments:manage`, `tools:admin`, `tools:manage_connections`,
`tools:manage_profiles` and `tools:manage_runtime`. From 1.21 KyoubeAI keeps them from operators
through standing core patches ([Who sets up agents](../SECURITY.md#who-sets-up-agents)). An operator
cannot create an agent or change its settings, instructions or command; pause, resume, terminate or
delete one (Studio's **On duty** switch says "Could not pause the agent" or "Could not resume the
agent"); approve or reject an agent's hire, or approve an agent's join request; invite an agent;
import a company bundle that creates or replaces agents or writes company skills (the full import
route and the safe route `POST /api/companies/:companyId/imports/apply` alike; an import into a new
company needs an instance admin on both); create or change company skills, a skill's saved test
inputs and test-run templates included (running a skill's test stays); approve or decline a skill
a connected app publishes (**Skills from connected apps** on the Skills page); create or rename an
agent through the onboarding seed; or connect accounts for the company or its agents (an email inbox
among them). Their own personal connections stay. The core's pages may still show operators **New
agent** and agent settings; the core refuses the request. Since 1.20.2 an operator cannot create an
agent's API key either, whatever permissions they hold; only the company's owners and admins, and
instance admins who are members, can.

Operators invite people only. An invitation that lets an agent join, one whose `allowedJoinTypes`
is `"agent"` or `"both"` (what the API uses when a request names none), needs `agents:create`, so an
operator's answers 403 `agent_invite_agent_create_required` and nothing is created. The core's invite
page sends `"human"` for people, so inviting people there works as before; through the API, send
`"allowedJoinTypes":"human"`. Agent invitations an operator made before 1.21 stay valid until they
expire or are revoked ([Moving to 1.21](upgrading.md#moving-to-121) has the commands to find and
revoke them). An agent that joins through one gets only the permissions the invitation names that
the operator holds when the join is approved, with the defaults every new agent gets; the others are
left out without a message. Invitations from owners, admins and instance admins are unchanged, and
an invitation an agent made keeps every permission it names.

The first start of 1.21 removes every permission outside the six from every existing operator, once
([Moving to 1.21](upgrading.md#moving-to-121)): the eight, and owner or admin permissions kept by
someone made an operator before 1.21. After that, a role change to operator takes away every
permission the operator role does not hold, and a change to admin or owner gives that role's
permissions at once.

**To let one person set up agents**, make them an admin. An owner can instead give an operator some
of the eight through the core's API: the core has no page for one person's permissions. The request
(`PATCH /api/companies/:companyId/members/:memberId/permissions`, which needs the owner's
`users:manage_permissions`) replaces the person's whole list with the one it sends, as
`{"grants":[{"permissionKey":"…"}, …]}`, so send their current permissions with the new ones. With
`$KYOUBE_URL` (the server's address), `$BOARD_API_KEY` (a board API key of an owner of the company),
`$COMPANY_ID`, and `$MEMBER_ID`, the operator's `id` from the first command:

```sh
# Every member's id, email, role and permissions
curl -fsS -H "Authorization: Bearer $BOARD_API_KEY" "$KYOUBE_URL/api/companies/$COMPANY_ID/members" \
  | jq '.members[] | {id, email: .user.email, role: .membershipRole, permissions: [.grants[].permissionKey]}'

# The operator's permissions as they are, plus agents:create and agents:configure
curl -fsS -H "Authorization: Bearer $BOARD_API_KEY" "$KYOUBE_URL/api/companies/$COMPANY_ID/members" \
  | jq -c --arg id "$MEMBER_ID" '{grants: ([.members[] | select(.id == $id) | .grants[] | {permissionKey, scope}]
      + [{permissionKey: "agents:create"}, {permissionKey: "agents:configure"}] | unique_by(.permissionKey))}' \
  | curl -fsS -X PATCH -H "Authorization: Bearer $BOARD_API_KEY" -H "Content-Type: application/json" \
      "$KYOUBE_URL/api/companies/$COMPANY_ID/members/$MEMBER_ID/permissions" --data-binary @- \
  | jq '[.grants[].permissionKey]'
```

Keeping each permission's `scope` keeps a `tasks:assign` grant that groups scoped as it is. A
permission given this way lasts across restarts; changing the person's role to operator later
removes it again.

**What operators can still do.** Groups decide who may give an agent work, not who may change it.
Anyone who may give an agent work, operators included, can ask it to run commands, and an agent runs
in the container as the server's user. Anyone who may assign tasks can set a project's, a task's or
an execution workspace's provision, teardown and runtime-service commands, which run on the server:
the core asks `tasks:assign` for them. Operators can still propose agents: they can file a
`hire_agent` approval, and an agent can ask to be hired; owners and admins decide. A `hire_agent`
approval can carry any configuration, a `process` command included, and an operator can request a
revision of one and resubmit it, so read the configuration of a hire before you approve it. Owners
and admins decide only while the company's `requireBoardApprovalForNewAgents` setting is on, and any
member but a viewer can change it (`PATCH /api/companies/:companyId`), so check it now and then.
Whoever files an agent's join request can claim the agent's API key once it is approved, and a new
agent holds the core's defaults for new agents (`agents:configure`, `skills:create` and the
`tools:manage_*` permissions among them, company-wide) and what its invitation names, so read the
permissions an invitation names and approve an agent's join request only when you know who filed
it. Someone an owner gave `agents:create` alone can add company skills by installing a team from the
core's teams catalogue, which asks only `agents:create`. With the experimental Dot binding on
(`enableOpenAiDot`), any signed-in member but a viewer can pair a ChatGPT Dot
with a Dot runner agent (provider `openai_dot`), and revoke the pairing. So an operator is still
trusted with the server, every company on it included
([Who sets up agents](../SECURITY.md#who-sets-up-agents)). If someone should not have that, invite
them as a viewer, or make them one. KyoubeAI's rules loop changes only the operator's `tasks:assign`
grant (see [What KyoubeAI changes in the core](#what-kyoubeai-changes-in-the-core)).

## Data levels

- A person's level is the highest level among their groups that set one. If none of their groups
  sets a level, their company role decides (owner and admin: `schema`, operator: `write`, viewer:
  `read`), as before.
- A group can lower an operator (an operator in a `read` group gets `read`) or raise one to
  `schema`. It never raises a viewer: the core refuses every change a viewer sends ("Viewer access is
  read-only"), so a viewer stays at `read` whatever their groups say, and the Data access page shows
  "role: viewer (groups cannot raise a viewer)".
- A group level is never below `read`. There is no `none`: every company member can read, and the
  Data page's reads rely on that (see `SECURITY.md`).
- The **Data access** page shows each person's level and where it comes from ("role: operator" or
  "group: Sales").

Level changes take effect on the person's next action.

## People are shown by id and role

The Groups page and the Data access people table list members by id and role. The core's plugin API
gives KyoubeAI no display names (the same gap as `viewer.name` in [apps.md](apps.md)).

## Apps

An app in a group is listed and opened only by members of one of its groups. Everyone else does not
see it in the gallery. Following a direct link shows "You don't have access to this app. Ask a company
admin." This applies to opening, running, saving data from and deciding in the app.

Apps that hand work to an agent ([app-tasks.md](app-tasks.md)) follow the same assignment rules as the
rest of KyoubeAI. When a person presses the button, the task is created as them, after the core's own
check of whether they may assign that agent. In a group that cannot assign a protected agent, the
person can open the app but the button is refused with the core's reason, and no task is created.

Restricting an app hides and refuses the app only. Its tables stay reachable on the Data page and
through any other app that declares them, at the person's own data level.

Apps take effect on the next request. An archived app keeps its groups, so restoring it restores its
restrictions.

## Agents

Someone outside the agent's groups cannot assign it a task or chat with it. The Groups page is where
an agent's restrictions are seen: each group lists its agents, and an agent in no group is open to
everyone. Only owners and admins see that page; anyone else who tries to assign or chat with a
restricted agent gets the core's own refusal. (Core 2026.1012.0 shows plugin tabs only on issues,
projects and workspaces, so there is no tab on the agent page.)

- **Takes effect within about a minute.** The agent rules loop (`kyoube agent-rules --watch`) applies
  group changes once a minute. Apps and data levels change at once.
- **Seeing is not restricted.** The core has no per-agent visibility, so people outside a group can
  still see its agents. Their tasks and runs follow the company's [visibility](#visibility).
- **Chat follows assignment.** Opening a chat with a protected agent, and sending a message in one,
  needs the right to assign that agent. Someone who loses the right can no longer reopen their old
  chat panel. The conversation stays readable as an issue.
- **Viewers.** On this core a viewer cannot assign work to or chat with any agent, in a group or
  not: the core refuses every change a viewer sends. Putting a viewer in a group gives them no agent.
  Owners, admins and operators keep chat with managers.
- Other actions in an already-open chat, such as answering an interaction card or uploading an
  attachment, are only checked against the chat's owner by the core.

## Visibility

Groups can also decide which projects and tasks people see. A company has one of two modes, set on
the Groups page:

- **Open** (the default): everyone in the company sees every project and task, as the core always
  did. Upgrading changes nothing until an admin switches a company.
- **Need-to-know:** operators and viewers see the projects of their groups and the tasks they are
  involved in, unless their group sees everything.

The page shows which mode the company is in: "Visibility: open — everyone in the company sees every
project and task." or "Visibility: need-to-know — operators and viewers see the projects of their
groups and the tasks they are involved in, unless their group sees everything."

**Who is restricted.** In a need-to-know company, an operator or a viewer is restricted unless they are
in a group that has **Sees everything in the company** ticked. Owners, admins and instance admins are
never restricted, and a broken policy never locks them out.

**What a restricted person sees.**

- The projects of their groups. A group lists its projects with the **Projects** picker on the group's
  form. A person in several groups sees the projects of all of them.
- The tasks they created, are assigned to, are responsible for, or chat in, and every subtask beneath
  those tasks, whichever project it is in. Every task in a project they can see is theirs to see too.
- Task creation inside that: a new task or subtask, or a plan's subtasks, may go into a project they
  see or under a task they see. A person creating a task anywhere else is refused.
- Agents, by name, role and status.

Search and the live updates the screen subscribes to follow the same rule. Search finds only what the
person may see, and its counts, pages and "more" are worked out from those matches alone. It does not
find tasks by a near spelling ("fuzzy" matches): the core looks for those only when no task matches
the words as typed, hidden ones and their comments and documents included, so they would give away
whether hidden work has the words. How long a search takes can still give that away, since the core
runs that extra look only when nothing matches as typed. It reads a fixed number of matches of each
kind for a query: the first 251 tasks, agents and projects and the first 100 artifacts, each kind in
the core's own order for it (tasks as the search ranks them, the others most recently changed first).
A match the person may see that is not among those is not found by search, however well it matches.
Hidden matches change what search finds only when one kind has more matches than that: they can push
a visible match out of reach, and when past 101 work products that match is a work product, its file
can then show up as an attachment instead. Lists and links still reach what search does not find.
The Inbox is built from the items whose tasks the person may see (for an agent's decision, the task it
came from and every task it would act on): its list, the count of each view (For you, Unassigned,
Company, Archived and Everyone; For you is the badge), the waiting count, the next snooze and the pages
come from those items alone, and For you shows only the receipts of questions and decisions about
tasks they may see. A restricted person does not get approvals there, which may name a task but are refused to
them everywhere (below), nor the items that name no task and are addressed to nobody in particular
(join requests, budget and agent-error alerts), a review the core marks stalled, a blocker holding up
other tasks, the blocker named on a blocked task's request, an agent's proposal to archive aging
Inbox items (it names items that may be hidden from them, with the agent's reason for each; opening
it answers "Decision not found" too), or the Inbox history page.
Claiming, routing ("Route to @x"), withdrawing, archiving or snoozing a card works only on a card of a
task they may see. Any other card answers "Card not found", the same answer as for a card that does
not exist, and nothing happens to it. Archiving or snoozing a card that stands for a group of cards
(an AI account's limit across tasks, or one task's retries) acts on the group as their Inbox shows it.
Live updates carry only a type and ids for a restricted person (and a run's status or an activity's
action name), enough for the screen to know what to refresh. Anything addressed by one task or
project follows it too: opening, changing or deleting a hidden task or project, or its documents,
comments, work products and the rest, by its id or by an identifier such as `PAP-17`, answers "not
found", the same answer as for one that does not exist.

**What refuses.** Some pages and answers are company-wide and cannot be cut down per person, so a
restricted person gets the core's error state instead: Activity, Approvals, Costs, Execution
workspaces, Timeline and run telemetry. The agent-action audit and the tool audit are
refused too, though operators hold both: they show hidden tasks' titles, comment excerpts and
tool-call summaries. So is the Commentary page (agents' commentary, with each entry's task title and
the start of its text), which every role holds, viewers included, from core 2026.1117.0, and a chat
channel's activity (its deliveries and publications, with their task links).

Some lists that any member, viewers included, could read before are refused too:
- the Inbox history page (resolved decisions and questions, with their tasks' titles), and the
  Inbox page's run history (failed and waiting runs, with their tasks' titles), which shows its error
  state;
- the assigned-work check, a diagnostic the web app does not show (how many assigned tasks are
  stalled, with some of their identifiers);
- the company's list of agent decisions and its counts (every decision's body, options and target
  tasks); a restricted person finds their decisions in the Inbox;
- every chat endpoint page: the endpoint, its setup, test status, resources, principals,
  conversations, activity, publication status and GitHub pages, which show chat-linked conversations
  and tasks. The list of chat endpoints stays open;
- the Grok binding page (the Grok agent's current task's identifier and title);
- the Artifacts page and an agent's artifacts list (every task's agent documents, work products and
  attachments, with the task's title);
- the tool action requests (each with its task's id and its full arguments);
- a tool connection's activity (each tool call's summaries and its task's title);
- every case page: the case, its events, documents, revisions, annotations and handoffs (linked tasks'
  identifiers, titles and statuses). The core's Cases are an experimental feature, off by default.
  Core 2026.1117.0 has no pipelines, so their pages are gone;
- the decision-training list and its export (each example carries a full snapshot of its task, with
  its comments); creating or previewing an example for a task they see still works;
- the company's list of feedback traces (a task's own traces follow the task);
- member profile pages, their own included: a profile lists the tasks the member was last involved
  in and their recent activity, which the core does not filter for need-to-know. The account menu's
  profile link shows "User profile not found for this organization.";
- the decision receipts in their own chat with an agent (the resolved decisions of that conversation,
  with titles, chosen options and tasks, which the core picks without need-to-know). The decisions
  themselves stay in their Inbox;
- Routines: the Routines page, a project's routines and every routine's page, with creating, changing
  or running a routine and changing its triggers, a built-in agent's routines included (running one,
  or turning its schedule on or off; the built-in agents are experimental, off by default). Every
  routine is refused, those of projects they see included;
- status cards (an experimental feature of the core, off by default): every card, whose summary can
  name hidden tasks, with creating, changing, refreshing or deleting one;
- summaries (experimental, off by default): every project's and workspace's generated summary, with
  writing or generating one;
- an agent's runtime state and task sessions on its page (its session for each task, hidden ones
  included), the assigned agent's provider rate limits on a task's page, and resetting an agent's
  session, for their own tasks too. The core asks `agents:create` for these, which an operator holds
  only when an owner gives it and a viewer does not hold. The rest of an agent's page stays;
- sending email from a task, their own tasks included (the core sends any task's attachments with
  it, checking only membership);
- on the Skills page, browsing project folders and scanning project workspaces for skills, their own
  projects included (the core lists any project's files there);
- installing a team from the catalogue, and previewing the install (the preview names the company's
  projects a bundled team's projects would collide with, hidden ones included). The catalogue and
  the list of installed teams stay;
- agents' secret proposals (each names the task it came from): the list and approving or rejecting
  one, their own tasks' included;
- where a secret is used (its usage), which names the projects, routines and agents it is bound to,
  hidden ones included. The list of secrets and a secret's own page stay;
- accounting (the ledger's health and inspection, invoices and cost adjustments), as Costs already
  was;
- a skill's test runs, the list and every run's page, a run whose harness task they may see included
  (with its harness task's documents, attachments, work products and output), and cancelling or
  deleting any run, the same refusal whichever run is named;
- an environment's leases, whatever the environment (each carries its run's workspace: the project,
  its folder, repository, a branch named after the task and the setup command; an environment's list
  holds every company's leases, so a person restricted in any of their companies is refused it), and
  one lease whose task is hidden from them or which has no task ("Environment lease not found"). The
  UI shows neither.

An operator cannot change the company's observability export (save, remove or test it), which sends
every agent run's telemetry elsewhere. Its settings page still opens and offers to save; saving is
refused. Nor can a restricted person export the company (the export carries every task), import a
package into it or preview one (an import with "replace" overwrites projects, agents and skills,
hidden ones included, and its preview names them), or change
anything on a chat endpoint: set it up, test it, change its resources, GitHub settings or links, link
their own GitHub identity to it, replay or resolve its deliveries, publications and actions, or
publish a task's comment to a chat conversation (which shows the comment and sends it to the external
chat).

The core's headless API (core 2026.1207.0, used by scripts and agent tools, not by the web app) is
refused to a restricted person where it reaches tasks across the company: its event stream, channels
(with their members, threads and posts), scheduled messages, claiming a queue's next task, creating
tasks in a batch, and its own form of the task list. Its actions on one task (claiming and releasing
it, assigning, handing off, cancelling or reopening it, its dependencies, asking, confirming, approving
or rejecting on it, and changing its key-value labels) are refused to them too, for their own tasks as
well, with one answer whatever task is named, because those actions answer a task that does not exist
in other words than a hidden one. The web app uses one of them: a restricted person cannot change a
task's key-value labels on its page. Reading, changing or commenting on a task through the API keeps
the same "not found" rule as the web app.

The core's Responsibilities (core 2026.1207.0, experimental and off unless an instance admin turns
them on) are refused to a restricted person as a whole, whether they are on or off: the company's
responsibilities, areas and dashboard, every responsibility with its tasks, runs, metrics, status
report and summary, filing a task under one, and a task's responsibility proposals and automation
conversation, for their own tasks too. A responsibility's pages list the tasks filed under it
without asking who may see them. A task's MCP app views and their tool calls follow the task: a
hidden task's views answer "Task not found", as a missing task's do.

The Apps review queue ("Ask first") is built on those action requests, so a restricted person cannot
allow or decline a tool action there, including one for their own task. They can still do so from
their own task's thread.

A run's panel of tool decisions answers "Run not found" when a task the run worked for is hidden from
the person, and opens as before for runs of tasks they may see. One agent decision answers "Decision
not found", to opening, deciding, dismissing or cancelling it alike, when it comes from or acts on a
task hidden from the person. One feedback trace answers "Feedback trace not found" when its task is
hidden from the person. Answering a run's runtime request (an approval or a question a running agent
waits on) answers "Heartbeat run not found" when a task the run worked for is hidden from the person.

Approvals are refused the same way: a restricted person sees none and cannot decide or comment on
one, even by its id, including one on their own task. Anyone who needs these should be in a group
that sees everything.

Decision queues do not refuse: they show only the items whose task the person may see, and agents'
error alerts, which the Inbox leaves out. For an agent's decision the core looks only at the task it
came from, so a queue can list the id of a decision aimed at a hidden task; triaging, keeping,
archiving or reviving such a decision, or adding it to or removing it from a queue, answers
"Attention source not found".

**Agents.** An agent that works for a restricted person sees what that person sees during that run. A
task it creates is visible to the person. An agent whose instructions assume company-wide context has
less to go on during that run. Agents themselves are not restricted: a restricted person still sees
them by name, role and status.

**Switching.** An owner or admin switches a company with **Switch to need-to-know** or **Switch to
open** on the Groups page. Switching to need-to-know first lists who becomes restricted, by id and
role, and asks you to confirm. If nobody is restricted yet (every operator and viewer is in a group
that sees everything), it says so.

**Licence.** Switching to need-to-know needs a valid licence. Switching back to open never does, and
neither does deleting a group. Without a licence, a company that is already need-to-know
stays need-to-know. Enforcement never depends on the licence, for the reason given under
[Licence](#licence).

**The policy files.** The groups plugin writes what the core needs to know to two kinds of file on
the home volume, in `/kyoubeai/kyoube/visibility/`: `index.json` (each company's mode) and
`<companyId>.json` (one per need-to-know company: who sees everything, and who sees each project). It
rewrites them on every group or mode change, when the plugin worker starts, and every five minutes
(the `write-visibility` job). The core reads them, re-checking every two seconds. The Files and notify
plugins read the same files.

**Fails closed.** If the policy of a need-to-know company, or the index, cannot be read, or the
decision module in the image does not load, operators and viewers are refused the covered reads and
writes: projects, tasks, comments and the two audits. Owners, admins and instance admins keep their
access. A refused state is read again at the next two-second check, so it heals as soon as the file is
back. A decision module that does not load (a broken image; the build checks it) is one of three
cases that reach owners too. Until the image is fixed:
- live updates are stripped for everyone;
- every page or action on one task or project, every run's panel of tool decisions, every answer to
  a run's runtime request, every action on one agent decision, feedback trace or environment lease,
  and every triage, retention or queue-item action on an Inbox
  item (a queue's item list included) answers "not found" to every person;
- the lists that refuse (listed under "What refuses") are refused to every person, along with every
  change made under them, and so is the observability export, its settings page included;
- operators and viewers get an empty Inbox.

`kyoube doctor` shows it.

The second case is a database error while checking one of these, in a company that is need-to-know:
one task or project, a run's tasks (also when answering its runtime request), a decision's tasks
(also when triaging or archiving it), a feedback trace's or an environment lease's task, the company of
an approval, a routine, a status card, an agent or a secret, one of those lists, or a change to the
observability export, a company export or an import.
When the error leaves the company unknown, it is enough that any company on the instance is
need-to-know. That page or action (for a list or a run's panel, only reading it; for the
observability export, only changing it) is refused to everyone, owners included, with "try again in
a moment", until the check succeeds again. A restricted person's Inbox is not part of this: when
checking its items fails, that person gets an empty Inbox.

The third is a database error while reading a person's role in a company that is need-to-know, or
whose policy cannot be read. Without the role an owner cannot be told from an operator, so the
covered reads and writes, the two audits included, are refused to that person whatever their role
until the role can be read again. Instance admins keep their access.

**Never set the shadow variables.** `PAPERCLIP_RESPONSIBLE_USER_AUTHZ_MODE=shadow` and
`PAPERCLIP_RESPONSIBLE_USER_AUTHZ_SHADOW` make the core only log an agent run that reaches past what
the person it works for may see, instead of refusing it. Do not set either on an instance that has a
need-to-know company. `kyoube doctor` fails if they are set. Need-to-know also needs the core to run
with sign-in (`PAPERCLIP_DEPLOYMENT_MODE=authenticated`, which `docker-compose.yml` sets); doctor
fails if it does not.

**Checking it.** `docker compose exec app kyoube doctor` prints a `visibility` line for the instance:
the decision module loads, the core patches are all in place, the shadow variables are unset, sign-in
is on, and the home directory matches where the core reads. Then it prints one `visibility <companyId>`
line for each need-to-know company: the database and the index agree, the file is present and valid,
and a count such as `2 sees all, 5 projects, 3 restricted`. A file whose `writtenAt` is more than 15
minutes old warns: the plugin worker writes it every five minutes, so check the `plugins` line and the
app log. A company that is need-to-know in only one of the database and the index fails, with the fix
(any group change rewrites the files).

**What it does not cover.** See `SECURITY.md`, Groups, "Visibility", for the full list. The ones to
know about:

- Most of the core asks its authorization decision, and KyoubeAI's patches cover search, live updates,
  task creation and everything addressed by one task or project. A few write routes addressed by an
  attachment or work-product id (deleting an attachment, changing or deleting a work product) check
  only that the person is in the company. Those ids appear only on the hidden task's own pages. The
  same goes for reading one email delivery by its publication id: the core checks only agents there,
  so a person who learns the id can read the record of that one email.
- Approving, declining or making a trust rule from a tool action request still checks only
  membership. A person who holds the id of a hidden task's request can act on it and read its
  arguments. Such an id still reaches a restricted person in the trust rules list, where a trust
  rule made from a request names it. `SECURITY.md` lists the other places checked.
- Up to 1.20.0, a member who knew the id of an active agent run could mint a tool session for it
  through the API (`POST /tool-gateway/sessions`, which the UI never calls) and call that run's tools,
  a run of a hidden task included. Since 1.20.1 the core refuses every person on that route, and on
  the plugin tool route (`SECURITY.md`, "Who can run an agent's tools").
- Task identifiers are sequential (`PREFIX-17`), and hidden task ids reach a restricted person in live
  updates and in a visible task's parent and ancestor links. They cannot be used to open anything: the
  task and project routes answer "not found".
- A task the person can see still shows the titles of its hidden ancestors, the name of its project
  when that project is hidden, and its blocked-by and blocks relations. Search keeps such a task's
  artifacts with their task title and project name.
- The dashboard and the sidebar badges show company-wide counts (open and in-progress totals, agent,
  cost and chart data), without titles.
- A restricted person who can give work to an agent with shell access can ask it to read hidden work:
  the shell reaches every project folder and the database. Need-to-know covers people through the UI
  and API, and agents through the API only. Keep the Terminal's allowed roles at owner and admin (the
  default) in a need-to-know company.
- A person can still create tasks under a hidden task or in a hidden project by accepting a
  `suggest_tasks` card they wrote on their own task that names it, and can move a task they see there.
  They cannot read it afterwards. The same goes for deciding an agent's decision about tasks they see
  whose option creates an unassigned task in a hidden project: they see that project's id and the
  draft, and the task is created there.
- Approvals, and the pages listed under "What refuses", are not cut down; they refuse.
- The Inbox leaves out approvals, which are refused to a restricted person everywhere, and what does
  not name a task the person may see: join requests, budget and agent-error alerts, decisions and
  failed runs of no task, stalled reviews, blockers holding up other tasks, and agents' proposals to
  archive aging items (even one about their own items), nor what goes with a card it leaves out,
  such as a review waiting on an approval. A provider limit's cards are led by one the person may
  see. Its history page refuses. It reads every card the person has, in two reads each time, so how
  long it takes to load grows with hidden items too.
- An app's tasks (`kyoube.tasks.list`, `get` and `cancel` in an app, and the assistant's
  `apps_task_list`, `apps_task_get` and `apps_task_cancel`) show a restricted person only the tasks
  they may read; any other answers as an id no task has. The limit of 25 open tasks per app counts
  everyone's, so its refusal tells a person how many open tasks others have there, up to 25.
- Plugins answer their own routes: the core judges nothing in them. KyoubeAI's plugins check the
  policy where they show task content; a plugin from elsewhere may not.
- Disabling the `kyoube.apps` plugin leaves the last written policy in force. To lift need-to-know
  without it, delete `/kyoubeai/kyoube/visibility/index.json`, then restart or wait two seconds.

## Private tasks and projects

From KyoubeAI 1.15 the core has private work of its own. A task can be marked private when it is
created, and a project can be made private with its own member list. A private task is readable only
by the person responsible for it, its creator, its assignee, the people and agents it is shared with
and, in a private project, the project's members. That covers task lists and counts, search,
activity, runs and their transcripts, documents and attachments. Subtasks of a private task are
private too; sharing a subtask does not share its parent. Owners and admins do not see private work
either, except through an audited emergency read (`?breakGlass=true`), which records who read it and
leaves a notice on the task.

It works alongside need-to-know, not instead of it: a person sees a task only when both allow it. A
private task is hidden from someone who could otherwise see everything in the company, and a
need-to-know company still hides the projects and tasks outside a restricted person's groups, which
private tasks cannot express.

**Kyoube plugins on a private task.** The core treats every plugin as someone who is not on the task,
so Kyoube's plugins cannot read a private task. Agents and people on it still use Kyoube data and apps
as usual. What does not work there:

- An app's confirm-first actions (Data & Apps) cannot be run against the task.
- Notify sends no notice about it.
- The task page shows no Files link.
- An app that started a task cannot follow or cancel it once it is private.

Two things stay company-wide on purpose, as the core designed them: the dashboard and sidebar totals
count private work (without titles), and the company's run list shows a locked row for a private
task's run, with only the agent, status, timing, tokens and cost.

Leave `PAPERCLIP_ISSUE_PRIVACY_MODE` unset (it defaults to `enforce`). `shadow` only logs what it
would refuse, and `off` turns private tasks off.

## Licence

Creating and changing groups needs any valid licence (see [licensing.md](licensing.md)). Without
one, the Groups page shows your groups read-only with a pointer to the licence page
(**Settings → System plugins → KyoubeAI Licence**).

Enforcement never depends on the licence. Existing groups keep restricting apps, agents and data
levels when the licence is free, expired or removed, and you can still delete them. Switching
enforcement off at expiry would silently open every restricted app and agent to everyone.

## What KyoubeAI changes in the core

Agent restrictions use the core's own mechanism, written by the agent rules loop
([agent-rules.md](agent-rules.md)). Each pass, per company:

- **Protected agents.** Every agent in a group is marked protected, so only someone holding a
  matching `tasks:assign` grant can assign it. KyoubeAI removes the mark again only from agents it
  protected for groups that no longer list them, and never from a manager agent the manager rule
  protects.
- **Operators.** An operator's unscoped `tasks:assign` grant is replaced by one scoped to every live
  agent except the restricted agents they are not allowed. Unrestricted agents and managers stay
  assignable.
- **Viewers** are never given an assignment grant: the core refuses their every change anyway.
- **Owners and admins** are not touched.
- **Grants set by hand.** A grant someone scoped by hand is left alone and reported. A grant
  someone changes after KyoubeAI wrote it is left as they set it. The exception is a row equal to the
  person's original role-default grant, or to what KyoubeAI last wrote: KyoubeAI treats that as its
  own and re-scopes it while restricted agents exist.
- **Undo.** When the last restricted agent goes, or a person becomes an owner or admin, the original
  grants are put back.
- **Suspended members** are left untouched until they are active again.
- **Agents KyoubeAI cannot protect.** If an agent's authorization policy has keys KyoubeAI does not
  change, KyoubeAI leaves it alone and reports it as skipped. The core already refuses everyone
  assignment to an agent with such a policy, so its groups change nothing there. The chat check
  covers protected agents only and does not cover such an agent.
- **Email inboxes.** From core 2026.1012.0 an agent can have an email inbox (an AgentMail connection)
  without the experimental Chat connectors setting. Every new email thread to it becomes a task
  assigned to that agent, and the core runs no assignment check for it, so a restricted agent with an
  inbox takes work from anyone who emails it. Setting up an inbox needs `tools:manage_connections`,
  which owners and admins hold, and from KyoubeAI 1.21 an operator only where an owner has given it
  ([Operators](#operators)).
- **Operators' role.** The loop does not change what operators may set up. Sixteen standing core
  patches in `docker/core-patches/patches.mjs` (their code is marked `kyoube-operator-setup`) keep
  the eight agent-setup permissions from operators: in the core's role defaults and invitations, in role
  changes, where the core decides an agent's hire or join request, imports a company bundle (its
  agents and its company skills), changes company skills, approves or declines a skill a connected
  app publishes, applies the onboarding seed or creates an
  invitation that lets an agent join without asking for them, in the permissions an agent joining
  through an operator's invitation gets, and once at the first start of 1.21 for existing operators,
  who keep only the six
  ([Who sets up agents](../SECURITY.md#who-sets-up-agents)). The build fails if a core release moves
  the code one of them anchors on.

Work-object visibility needs ten standing core patches, the `visibility-*` entries in
`docker/core-patches/patches.mjs`. Three, `visibility-board-decide`, `visibility-live-events` and
`visibility-search-filter`, call KyoubeAI's decision module (`/opt/kyoube/visibility/decide.mjs`) in
the board branch of the core's authorization decision, in its live-events socket and in its company
search; `visibility-search-scope` calls nothing, and lets that search run for a person refused company
scope on visibility grounds, so the filter can cut the answer down. Three, `visibility-create-check`,
`visibility-create-child-check` and `visibility-create-plan-check`, make the core's task, subtask and
plan routes ask the same decision when a person creates a task without naming an assignee, which the
core otherwise does not check. One, `visibility-route-gate`, puts the decision in front of every route
addressed by a task or project id or task identifier, many of which check only that the person is in
the company, in front of the company-wide lists that show hidden tasks' content to any member, and in
front of a run's tool decisions. One, `visibility-attention-filter`, hands the Inbox's feed, its
summary and badge, and its task index to the decision module's Inbox filter for a restricted person,
and asks the module about each card a restricted person claims, routes or closes before the core
acts on it.
One, `visibility-import-check`, makes the company import ask the same decision about the company it
imports into, which the core checks only for membership.
The core's own private tasks hide a single task or project from everyone not named on it, but the
core has no rule that hides by group, so without these patches everyone in a company sees all of its
open tasks and projects. On core 2026.1117.0, as on 2026.1023.0, the live-events patch filters what
the core's own privacy check already lets through, and the search filter runs after the core's own
private-task filter. The build fails if a core release moves the code one of them anchors on.

Chat needs one standing core patch, `groups-chat-open-assign-check` and
`groups-chat-message-assign-check` in `docker/core-patches/patches.mjs`. It adds the core's own
assignment check to the chat routes, for protected agents only. The build fails if a core release
moves the code it anchors on.

Groups do not depend on the agent working rules. With `KYOUBE_AGENT_RULES=off` the loop keeps
running and syncs only user groups each minute, so adding or deleting a group still takes effect.
`kyoube agent-rules off` does not remove group enforcement. Delete the groups to lift it.

## Troubleshooting

- The Groups page shows **Agent rules last synced N min ago**, with the error if the last pass
  failed. If it says the rules have not synced, or the time is old, check that the loop is running.
- If the agent-access list cannot be read, or is malformed, KyoubeAI skips the group step for that
  company and reports it. It never applies an unreadable list as "no groups", which would lift every
  restriction. The current restrictions stay as they were.
- `docker compose exec app kyoube doctor` shows group failures and skipped agents with the agent
  rules lines, and warns when the last pass is more than 5 minutes old. With `KYOUBE_AGENT_RULES=off`
  they appear on their own `user groups` and `user groups skipped` lines.
- `docker compose exec app kyoube agent-rules --once` runs a pass now and prints every message.
- The group routes answer only the agent rules loop, which proves itself with the rules token
  (`/kyoubeai/kyoube/rules-token`, see [agent-rules.md](agent-rules.md)), or a company owner or admin.
  Studio's `/ask-levels`, which the same loop reads, answers the same callers.
  The board key's user must be a member of each company, in any role: the core refuses the key in a
  company it does not belong to, before any plugin runs. The rules token only lets that member pass the
  owner-or-admin check without being an owner or admin. If `kyoube doctor` says the board key's user
  does not have access to a company, add that user to it as a member. If it says a plugin refused the
  kyoube CLI, check that the token file exists and that the `node` user can read it.
- A restricted person who can still assign an agent: wait a minute, then check the pass report for
  "has a custom assignment grant" or a skipped agent.
