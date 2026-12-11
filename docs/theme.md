# The Studio theme

KyoubeAI's own look ("Studio") comes from two parts, and neither edits the core:

- **`docker/theme/`** — a build-time step, like the rebrand. It adds a stylesheet of brand tokens and
  a sidebar/dashboard skin, inlines a small boot script, and makes a few display-text changes. It
  runs in `docker/Dockerfile` on the pristine core layer, after `docker/core-patches` and before
  `docker/rebrand`.
- **`plugins/kyoube-studio/`** (`kyoube.studio`) — an ordinary plugin on the public SDK. It draws
  the Home page, the sidebar's Build group and Team roster, the Workspace link and page, and the
  agent characters.

## What people see

- **Brand.** The website's palette: zinc neutrals, a deep teal accent (`#0f766e`, `#2dd4bf` in
  dark), five section tints, Inter for text and Instrument Serif for greetings and page names. The
  app opens **dark**; a choice made with the theme toggle is remembered and wins.
- **Sidebar.** A search field (⌘K / Ctrl K) and one solid **New task** button; then Home, Inbox,
  Tasks and Projects; a **Build** group (Data, Apps, Routines); a **Team** roster with each agent's
  character, a live status dot and what they are doing; and **Workspace** at the bottom. The collapsed
  rail keeps the same order, icons and faces only.
- **Moved to the Workspace page.** All agents (with the org chart), members and invites, Audit,
  Timeline, Costs, Approvals, Skills, Artifacts, Projects, Plugins, Settings, and (for owners and
  admins) System plugins and Terminal: the core's whole Org section, and the Artifacts and Skills links.
  Every one is still reachable from ⌘K and its own URL.
- **Home** (the dashboard). A greeting that says how many things need you; a three-step getting-started
  strip until each step is done (or dismissed); **Needs you** (approvals, reviews, blocked tasks, agents
  in error, each with one verb); **Your team right now**; and **Latest updates**. The core's metrics
  and charts follow below; its live-runs panel, which the team panel replaces, is hidden.
- **Renames.** Dashboard is called **Home** (the mobile bar already said so). With the core's
  experimental Responsibilities switch on, the sidebar's "Dashboard" opens the core's Responsibilities
  page instead, and that link and the page's breadcrumb keep the core's word. The core calls its
  outside-tools area the **Plugins** marketplace (since 2026.1207; Connectors from 2026.916), which
  keeps "Apps" for KyoubeAI's Apps (AI-built apps over company data); the three access-profile pages
  that still say "Apps" in their breadcrumb say Plugins too. A plugin page is titled by its page
  ("Data", "Workspace") instead of "System plugins › <plugin>", and KyoubeAI's own pages drop the
  host's Back link.
- **Toasts on phones.** Below 640px wide, at most the two newest toasts show, above the bottom tab
  bar and inside the screen's edges (where the core itself puts them since 2026.1207); the rest are
  in Inbox.
- **Agent profile** (`/<company>/team/<agent>`, the Concept C page). A header with the agent's
  character and live status, its name in the display face, its title, whom it reports to and the
  harness it runs on; an **On duty** switch, **Chat** (opens the task you would talk to it in) and
  **Assign task**. Tabs: **Overview** (what it is working on now with its own latest notes, recent work,
  tasks done this week, open tasks, spend this month, its skills, a **Can change agents** switch and a
  **Can ask other agents** control, who it works with) and **Tasks** are
  Studio's; **Instructions**, **Skills** and **Settings** open the core's own agent views, and **Runs**
  opens the core's Audit runs filtered to the agent. Every link to an agent's default view opens the
  profile: the roster, Home, the org chart, the agents list and the task assignee links alike (the
  plugin redirects the core's `/agents/<agent>` and `/agents/<agent>/overview`, and the
  `/agents/<agent>/dashboard` of cores before 2026.916). The core's agent page keeps its other views,
  with the agent's character over its header avatar and its name in the display face. Since core
  2026.1207 the core heads its page with the agent's name again, with the harness link and the agent's
  title (its role) on the line under it, which is the profile's order; the theme only sets the name in
  the display face (by structure, never by text). On a phone the core lays the header out itself (since
  2026.1207 a grid with the action buttons on a row of their own); a header not shaped as the theme
  read it keeps the core's look. Its **Overview**
  entry leads back to the profile. `/agents/<agent>/overview?classic=1` still shows the core's own
  overview.
- **Characters.** Each agent gets a face drawn from the icon picked in its settings (tint, hairstyle,
  accessory) and its name (skin tone, hair colour), so two agents with the same icon still differ. An
  agent with no icon gets a face from its name; `bot`, `cpu` and `circuit-board` are robots. The
  generator is `plugins/kyoube-studio/src/characters.ts`. **Limit:** the core has no picture field for
  agents, so other core surfaces (task assignee chips, the org chart, the agents list) keep its line
  icons and initials. Adding agent pictures upstream is the fix.

## How it survives core updates

| Layer | Relies on | Guarded by |
|---|---|---|
| Tokens (`theme.css`, top) | the CSS custom properties the core's light/dark switch reads (`--background`, `--sidebar`, `--radius`, …) | `theme.mjs` fails the build if the core stops declaring any of them |
| Skin (`theme.css`, rest) | route links (`href`), ARIA labels, `lucide-<name>` icon classes, and our own `data-kyoube-*` markers | the route, ARIA and icon hooks are anchors in `anchors.mjs`; every rule that hides or moves core UI is gated (below) |
| Phone toast cap (`theme.css`, last block) | the toast viewport's `aria-live`/`aria-atomic` attributes and its column-reverse list; the core keeping the newest toast first | the `toast-viewport` and `toast-list` anchors; after a bump, check `ui/src/context/ToastContext.tsx` still prepends new toasts |
| Live indicators (`theme.css`, "Live" block) | the pulsing blue dot every core liveness chip and "N live" count is built around (an empty span with `.animate-pulse` or the agent page's `.tc-live-ping`, `bg-blue-*`); the core colours them with Tailwind blue utilities, so `--liveness-blue` reaches only the message bubbles. A dot is empty, so the running tool icon (same classes, holds an svg) stays blue | the `live-ping-dot` anchor, and the spec's selector and class-string cases. After a bump, look at a task header, the agents list and the sidebar while an agent runs |
| Agent header (`theme.css`, "core agent page") | the h1 holding the agent's name and the line under it ending in the agent's title (the core's `.agent-header-custom-title`) | the `agent-header-title` and `agent-header-name` anchors; the rule needs the line to end in the title, so a different header (core 2026.1117 put the title in the h1) keeps the core's look |
| Text rules (`rules.mjs`) | string literals in the compiled bundle, never minifier names | each rule must match exactly its declared count or the build fails |
| Studio plugin | the published plugin SDK (slots, `order`, `useHostNavigation`, `useHostLocation`, `ctx.agents/issues/approvals`) | the SDK pin, the plugin's tests, the smoke, and the weekly upstream-beta run |
| Agent profile actions | the core's documented board API (`POST /api/agents/{id}/pause`, `/resume`, `POST /api/companies/{id}/issues`), called as the signed-in person | the core's own permission checks; the live check follows an agent through the profile and the core tabs |
| Can change agents switch | the plugin SDK's `ctx.authorization.grants` (the core's board API lists no agent's grants and replaces them all on write), adding or removing the agent's `agents:configure` grant and keeping every other | the Studio worker lets only a company owner or admin flip it, read from the host's signed-in actor; the core UI has no control for this grant |
| Can ask other agents control | the Studio worker's `agent.change-ask-level` action, which keeps the level in Studio's plugin state; `kyoube agent-rules` reads it through Studio's `POST /ask-levels` route | the Studio worker lets only a company owner or admin change it, read from the host's signed-in actor; the route admits only the loop's rules token or an owner or admin |

**Shell.** Core 2026.916 made its streamlined shell (a Work section, an Org section and Recent tasks)
the default, and the skin targets it. An instance can switch back to the legacy shell under
Settings → Experimental → **Streamlined UI**; Studio still renders there, but the legacy sidebar's
Agents and Organization sections stay visible.

Core 2026.1117 ships three sidebars in the bundle: the Coordinator workspace's (the new default,
`aside.coordinator-sidebar`, with Chat, Tasks and Inbox and no sidebar plugin slot), the streamlined
classic one in the main chunk (people reach it with Settings → Experimental → **Classic workspace**),
and an older one in the lazily loaded `Layout.production` chunk.

**The build's sidebar check covers the classic sidebar only.** The check reads every bundle file
against `SECTIONS`, picks the one file in which every section matches, and fails if none or more than
one does; `--report` prints that file. The Coordinator sidebar and the legacy chunk are read too, and
rejected because their sections do not match, so a pass says nothing about them: the default layout
can change, or show no Studio roster, with the check green. When no file matches, the failure names
the routes that differ in the closest file, but not which file that is. Upstream's Pipelines are gone, so
`/pipelines` is no longer expected. The skin does not style the Coordinator layout.

Since core 2026.1207 the classic sidebar builds its Chat, Tasks, Inbox and Dashboard links into
variables before its markup and places them by the experimental switches (Tasks sits in Work by
default, in the top group with Responsibilities on). So the `top` scan opens at the class map the
component is declared after (`"primary-sidebar-surface"`, the class of its own aside) and runs to the
Work header: it holds those links and the top group's own. `work` holds only the links written inside
the Work section.

**The theme and the Studio sidebar are built for the Classic layout**, so KyoubeAI 1.19 puts each
person on it once, through the core's per-person preference (`kyoube layout`,
[operations.md](operations.md#the-classic-layout-is-the-default)); the core's default is not patched.
A person who switches to Coordinator gets the theme's tokens, fonts and Studio's own pages, but not
the Studio sidebar, the agent redirect or the agent's avatar.

**Which plugin slots each layout renders (core 2026.1117.0, read from the bundle and the running UI).**
Whoever wants to support the Coordinator layout later has to move whatever is in the second column.

| Slot type | Used by | Classic | Coordinator |
|---|---|---|---|
| `sidebar` | Studio (Build label, Routines, Team roster), Apps (Data, Apps), Terminal | yes (`ClassicSidebar`) | no |
| `sidebarPanel` | Studio (Workspace link) | yes | no |
| `projectSidebarItem` | Files (project nav item; the project's Files tab is a `detailTab` and stays) | yes | no |
| `page` | Studio (Workspace, Team), Apps (Data, Apps), Notifications, Terminal | yes | yes, by URL only: nothing in Coordinator's sidebar or More menu links to them |
| `dashboardWidget` | Studio Home, Notifications | yes | yes (the Dashboard page, under More) |
| `companySettingsPage`, `settingsPage` | Apps (Data access, Groups), Licence | yes | yes (the settings sidebar lists them) |
| `detailTab` | Files | yes | yes |
| `globalToolbarButton` | Files (task page button), Licence chip | yes | yes |
| `appShellOverlay` | none | yes, on every page at every width | yes, same |

`appShellOverlay` is the one slot the host mounts once for the signed-in shell, whatever the layout,
route or width, and keeps mounted across navigation. It is where the shell flag, the `/agents/<ref>`
redirect and the header avatar would have to live to work in Coordinator; using it takes a manifest
slot and the `ui.action.register` capability.

**Phones, Classic.** On `/agents/<ref>` the core's agent page brings its own contextual sidebar. On a
desktop it sits beside the main sidebar, so Studio's roster stays mounted. On a phone, since core
2026.1207, the drawer has **Workspace** and **Agent** tabs and opens on Workspace, the main sidebar,
so the roster is mounted there too, and with it the shell flag, the redirect and the avatar (cores
2026.1023 to 2026.1117 showed the contextual sidebar *instead of* the main one, so none of them was).

**Home's "Open Inbox" link** goes to `/inbox`, the Classic Inbox. There is no route that is the Inbox
in both layouts: Coordinator's own Inbox is `/decisions` (a different page, the decision inbox), and
Coordinator redirects `/inbox` to Tasks (`/issues?view=mine`). The link is left as the Classic one.

**Fail safe.** Every skin rule that hides or moves core UI applies only while the Studio layout is on:
the Studio roster (`[data-kyoube-studio="team"]`) is on the page, or `boot.js` has flagged the page
(`<html data-kyoube-shell="studio">`) while the plugin's UI loads. The flag clears itself after six
seconds if the roster never appears. So a missing or broken plugin, or a hook that stopped matching,
shows the stock sidebar rather than a broken one. A unit test fails if a hiding rule is added without
the gate.

**Checks, in the order they run on a core bump:**

1. `pnpm test` runs `docker/theme/tests` against excerpts of the real compiled core
   (`tests/fixtures/core-*.mjs`), including a failure test for every kind of upstream change.
2. The image build runs `theme.mjs`, which checks every rule, anchor, sidebar section and token
   against the new core **before writing anything** and fails naming what moved.
3. `scripts/smoke.sh` checks the served theme with curl, then `scripts/studio-live-check.mjs` signs
   in with headless Chrome and checks the design as rendered: dark by default, the Studio sidebar,
   Home above the charts, the Workspace page, an agent opened through the core's own URL landing on
   the profile (and the core agent views showing its character), and the stock sidebar returning when
   `kyoube.studio` is disabled. `scripts/onboarding-live-check.mjs` then walks the first-run wizard to
   a skipped harness sign-in (the onboarding patches in docker/core-patches). Both save screenshots to
   `STUDIO_SHOTS_DIR`, which CI uploads as the `studio-screenshots` artifact.
4. The weekly `upstream-beta` workflow does all of this against the core's `:beta` image.
5. The smoke also runs `scripts/plugin-css-check.mjs` over the plugin UI bundles the image ships and
   the stylesheet it serves: the plugins carry no Tailwind, so a class the core's build has no rule
   for does nothing, and a core bump changes which classes it has. A reported class is fixed in the
   plugin (a class the stylesheet has, or the plugin's own CSS). To run it by hand on a new core:
   `docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:<version> -c 'cat /app/ui/dist/assets/index-*.css' > core.css`,
   `pnpm build`, `node scripts/plugin-css-check.mjs core.css`. CI does not run it outside the smoke:
   it needs the stylesheet of an image.

## After a core bump

Read the `theme:` lines in the build log:

```
theme: 8 text rules applied in 9 file(s): home-sidebar-label 2/2, …
theme: anchors 23/23; sidebar sections top=10, work=6, org=4 verified in ui/dist/assets/index-<hash>.js
theme: 53 core tokens overridden, all still declared by the core
theme: linked /assets/kyoube-theme.css after the core stylesheet; 5 font files in /fonts/kyoube
```

A `(new: …)` after a section that the skin keeps (top, work) is information: the new link stays
visible. When the build stops, the message says what to change:

| Message | What to do |
|---|---|
| `text rule "<id>" matched N time(s) … expected M` | Find the string in the new bundle and update the pattern in `docker/theme/rules.mjs`. Never relax `expect`. |
| `anchor "<id>" matched 0 time(s)` | The hook the skin uses moved. Update the selector in `theme.css` and the anchor in `anchors.mjs`. |
| `sidebar section "org" changed: added [/x]` | The skin hides that section, so give the new link a card in `plugins/kyoube-studio/src/ui/links.ts`, then update `SECTIONS` in `anchors.mjs`. |
| `sidebar section "org" not found` | The literal that ends the Org section's scan (the legacy shell's Organization section) is gone upstream. Set that entry's `end` in `SECTIONS` to the next literal after the Org section in the Sidebar component. |
| `the core no longer declares --x` | Find the token that replaced it in the core's `index.css` and update `theme.css`. |

Then refresh the test fixture from the new core image and look at the Studio screenshots from the
smoke:

```bash
dist="$(mktemp -d)/dist"
id=$(docker create ghcr.io/paperclipai/paperclip:<version>)
docker cp "$id":/app/ui/dist "$dist" && docker rm "$id"
node docker/theme/tests/fixtures/extract.mjs "$dist" docker/theme/tests/fixtures/core-<version>.mjs
```

and point `theme.spec.mjs` at the new fixture.

## Changing the design

- **Colours, fonts, radius:** the tokens at the top of `docker/theme/theme.css`. Set every colour in
  both `:root` and `.dark` (a test checks this).
- **Sidebar order:** `SIDEBAR_ORDER` in `plugins/kyoube-studio/src/manifest.ts` and the `order` of the
  Data, Apps and Terminal slots in their own manifests (a test keeps them in step).
- **Home, the agent profile and the Workspace page:** `plugins/kyoube-studio/src/ui/` (the profile's
  data is shaped in `src/profile.ts`; the redirect and the core-header character are in
  `src/ui/agent-route.ts`).
- **Characters:** `ICON_TRAITS` in `plugins/kyoube-studio/src/characters.ts`.

## The rule it follows

`docker/theme` is the second standing exception to "Never patch the core" (CONTRIBUTING.md), next to
the rebrand, and for the same reason: it changes presentation only, it is re-applied on every build to
the pristine core, and it fails loudly when upstream moves. It may set tokens, add CSS, change display
text and the default theme. Anything that needs data or behaviour belongs in the Studio plugin, on the
public SDK.
