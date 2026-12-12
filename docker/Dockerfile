# syntax=docker/dockerfile:1.7
ARG KYOUBE_CORE_VERSION=2026.1207.0

# ---------------------------------------------------------------------------
# Stage 1: build the Kyoube bootstrap CLI and plugins with pnpm.
# ---------------------------------------------------------------------------
FROM node:24-trixie-slim AS kyoube-build
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY docker/bootstrap/package.json docker/bootstrap/
COPY plugins/kyoube-terminal/package.json plugins/kyoube-terminal/
COPY plugins/kyoube-apps/package.json plugins/kyoube-apps/
COPY plugins/kyoube-files/package.json plugins/kyoube-files/
COPY plugins/kyoube-studio/package.json plugins/kyoube-studio/
COPY plugins/kyoube-agent-rules/package.json plugins/kyoube-agent-rules/
COPY plugins/kyoube-license/package.json plugins/kyoube-license/
COPY plugins/kyoube-notify/package.json plugins/kyoube-notify/
COPY packages/kyoube-app-sdk/package.json packages/kyoube-app-sdk/
COPY packages/adapter-antigravity/package.json packages/adapter-antigravity/
COPY packages/license/package.json packages/license/
COPY packages/visibility/package.json packages/visibility/
COPY packages/plugin-kit/package.json packages/plugin-kit/
RUN pnpm install --frozen-lockfile
COPY docker/bootstrap docker/bootstrap
COPY plugins plugins
# .dockerignore excludes **/dist, so the app SDK bundle the apps plugin inlines
# into its UI is built here from source by `pnpm -r build` (topologically
# ordered by the plugin's workspace:* devDependency on it). @kyoube/plugin-kit
# has no build: each plugin and the bootstrap CLI bundle its source.
COPY packages packages
RUN pnpm -r build \
 && pnpm --filter @kyoube/bootstrap deploy --prod /out/bootstrap \
 && pnpm --filter @kyoube/plugin-terminal deploy --prod /out/plugins/terminal \
 && pnpm --filter @kyoube/plugin-apps deploy --prod /out/plugins/apps \
 && pnpm --filter @kyoube/plugin-files deploy --prod /out/plugins/files \
 && pnpm --filter @kyoube/plugin-studio deploy --prod /out/plugins/studio \
 && pnpm --filter @kyoube/plugin-agent-rules deploy --prod /out/plugins/agent-rules \
 && pnpm --filter @kyoube/plugin-license deploy --prod /out/plugins/license \
 && pnpm --filter @kyoube/plugin-notify deploy --prod /out/plugins/notify \
 && pnpm --filter @kyoube/adapter-antigravity deploy --prod /out/adapters/antigravity \
 && mkdir -p /out/license && cp packages/license/dist/enforce.mjs /out/license/enforce.mjs \
 && mkdir -p /out/visibility && cp packages/visibility/dist/decide.mjs /out/visibility/decide.mjs \
 && test -f /out/visibility/decide.mjs \
 && test -f /out/license/enforce.mjs \
 && test -f /out/bootstrap/dist/kyoube.mjs \
 && test -f /out/adapters/antigravity/dist/index.js \
 && test -f /out/adapters/antigravity/dist/ui-parser.js \
 && test -f /out/plugins/terminal/dist/manifest.js \
 && test -f /out/plugins/apps/dist/manifest.js \
 && test -f /out/plugins/apps/dist/sql-parse-thread.mjs \
 && test -f /out/plugins/files/dist/manifest.js \
 && test -f /out/plugins/studio/dist/manifest.js \
 && test -f /out/plugins/agent-rules/dist/manifest.js \
 && test -f /out/plugins/license/dist/manifest.js \
 && test -f /out/plugins/notify/dist/manifest.js

# ---------------------------------------------------------------------------
# Stage 2: the runtime image = the upstream core image + KyoubeAI.
#
# No agent harness is baked in. People install the ones they want from the
# Terminal page (`kyoube harness install <name>`, or any installer) into
# /kyoubeai/.local on the home volume. That directory is first on PATH for the
# server, every agent run and every shell, so an install survives down/up,
# image updates and core bumps. The core image's own CLIs (claude, codex,
# gemini, kimi, opencode in /usr/local/bin) stay as fallbacks a user install
# shadows. See README.md, "Harnesses", and SECURITY.md, "Terminal".
# ---------------------------------------------------------------------------
FROM ghcr.io/paperclipai/paperclip:${KYOUBE_CORE_VERSION}
USER root

# KyoubeAI's home. The base image sets HOME=PAPERCLIP_HOME=/paperclip and gives
# the node user that passwd entry. Everything upstream derives from
# PAPERCLIP_HOME (its packages/shared home-paths module) and its own entrypoint
# chowns `${PAPERCLIP_HOME:-/paperclip}`, so moving the three variables moves
# the whole tree without patching a file. /paperclip is removed outright: on an
# install migrated from 0.1.x, docker/entrypoint.sh recreates it as a symlink
# for as long as the migration marker exists (spec §5); a fresh install never
# has it.
ENV HOME=/kyoubeai \
    PAPERCLIP_HOME=/kyoubeai \
    PAPERCLIP_CONFIG=/kyoubeai/instances/default/config.json
RUN mkdir -p /kyoubeai && chown node:node /kyoubeai && usermod -d /kyoubeai node && rmdir /paperclip

# The Terminal can install anything: `node`, the user the server, its agents
# and every Terminal shell run as, gets passwordless sudo. That is a small step
# from the existing trust (`node` already owns /app and can read the server's
# environment), and the container stays the boundary (SECURITY.md, Terminal).
# The extra packages are what harness installers commonly assume. libatomic1 is
# for the official Node 26 builds (x64 and arm64) that installers
# such as Hermes download for themselves; the image's own Node does not need it.
#
# System packages someone adds later are kept: apt-record (a DPkg hook) writes
# their names to the home volume and apt-restore (docker/entrypoint.sh) puts
# them back after a recreate. The baseline it compares against is every
# package chosen up to here, so this must stay the last apt step in the file.
RUN apt-get update \
 && apt-get install -y --no-install-recommends sudo unzip xz-utils python3-venv libatomic1 \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /opt/kyoube \
 && apt-mark showmanual | LC_ALL=C sort -u > /opt/kyoube/apt-baseline.txt
COPY docker/system/sudoers /etc/sudoers.d/kyoube
COPY docker/system/90kyoube /etc/apt/apt.conf.d/90kyoube
COPY docker/system/kyoube-profile.sh /etc/profile.d/kyoube.sh
COPY docker/system/npmrc /usr/local/etc/npmrc
COPY docker/system/apt-record docker/system/apt-restore /usr/local/lib/kyoube/
# /opt/kyoube and everything in it belong to `node`: here the folder and the baseline, and every COPY into it below
# says --chown=node:node (a recursive chown after them would copy every file into a layer of its own).
RUN chmod 0440 /etc/sudoers.d/kyoube \
 && visudo -cf /etc/sudoers.d/kyoube \
 && chmod 0644 /etc/apt/apt.conf.d/90kyoube /etc/profile.d/kyoube.sh /usr/local/etc/npmrc /opt/kyoube/apt-baseline.txt \
 && chown node:node /opt/kyoube /opt/kyoube/apt-baseline.txt \
 && chmod 0755 /usr/local/lib/kyoube/apt-record /usr/local/lib/kyoube/apt-restore \
 && gosu node sudo -n true \
 && mkdir -p /tmp/npm-check && chown node:node /tmp/npm-check \
 && test "$(gosu node env HOME=/tmp/npm-check npm_config_cache=/tmp/npm-check sh -c 'cd /tmp && npm config get prefix')" = /kyoubeai/.local \
 && rm -rf /tmp/npm-check \
 && test -x /usr/local/bin/claude \
 && ldconfig -p | grep -q 'libatomic\.so\.1 ' \
 && ! command -v pi && ! command -v hermes \
 && test -z "$(ls -A /kyoubeai)"
ENV PATH=/kyoubeai/.local/bin:${PATH} \
    NPM_CONFIG_PREFIX=/kyoubeai/.local

# Everything the compose healthcheck, the entrypoints and CMD start by absolute path must still be in the core image
# (a core bump that moves one fails here, not at the first start). The last two are relative to the core's /app.
RUN test -x /usr/bin/curl && test -x /usr/bin/tini && test -x /usr/sbin/gosu && test -x /usr/local/bin/docker-entrypoint.sh && test -x /usr/local/bin/node && test -f /app/server/dist/index.js && test -f /app/server/node_modules/tsx/dist/loader.mjs

# ---------------------------------------------------------------------------
# Core patches: fixes to upstream bugs applied to the pristine core layer while
# the same fix is on its way upstream (docker/core-patches/patches.mjs, one
# documented entry per patch, each naming its upstream issue or PR). Every
# pattern must match exactly as declared or this build fails — so a core bump
# that changes the code, or that already carries the fix, stops here with the
# patch's id, which is the cue to delete it. An entry that declares the
# upstream fix's own shape (upstreamFix) is skipped instead, with
# "<id>: already fixed upstream", on a core that carries that fix exactly once
# (a pre-release, in the weekly beta build). Runs before the rebrand so the
# asset renaming below hashes the patched bundle. See CONTRIBUTING.md,
# "Never patch the core", for the rule this is the narrow exception to.
# --core-version is the core this build is FROM; when it is not the one the
# patches are written for (usually a KYOUBE_CORE_VERSION left in .env by an
# earlier release), a failure says so before naming the patch.
# ---------------------------------------------------------------------------
ARG KYOUBE_CORE_VERSION
COPY --chown=node:node docker/core-patches/apply.mjs docker/core-patches/lib.mjs docker/core-patches/patches.mjs docker/core-patches/ask-level.mjs docker/core-patches/setup-token-screen.mjs docker/core-patches/mcp-bridge.mjs docker/core-patches/operator-setup.mjs /opt/kyoube/core-patches/
RUN gosu node node /opt/kyoube/core-patches/apply.mjs --root /app --report --core-version "${KYOUBE_CORE_VERSION}"
# The licensing hook (a standing core patch above) imports Better Auth's APIError.
# Check the hook marker is in the served auth module, that the module has exactly
# one databaseHooks block (a second one could override the hook), that it still
# parses, and that APIError resolves for the runtime user. The seat check bundle
# itself is copied in below with the rest of /opt/kyoube.
RUN grep -q 'kyoube-license-seat-limit' /app/server/dist/auth/better-auth.js \
 && test "$(grep -c 'databaseHooks' /app/server/dist/auth/better-auth.js)" -eq 1 \
 && cd /app/server && node --check dist/auth/better-auth.js \
 && cd /app/server && gosu node node --input-type=module -e 'const { APIError } = await import("better-auth/api"); if (new APIError("BAD_REQUEST", { code: "X", message: "x" }).statusCode !== 400) process.exit(1)'

# The agent-questions check (a standing core patch above) imports
# /opt/kyoube/core-patches/ask-level.mjs. Check the marker is in the served
# interactions service, that the service still parses, and that the module
# loads for the runtime user and exports applyAskLevel. Without it every
# question from an agent to an agent is refused (kyoube_ask_check_failed).
RUN grep -q 'kyoube-ask-level' /app/server/dist/services/issue-thread-interactions.js \
 && cd /app/server && node --check dist/services/issue-thread-interactions.js \
 && gosu node node --input-type=module -e 'const m = await import("/opt/kyoube/core-patches/ask-level.mjs"); if (typeof m.applyAskLevel !== "function") process.exit(1); console.log("ask-level ok")'

# The MCP connector (standing core patches above) imports
# /opt/kyoube/core-patches/mcp-bridge.mjs to list and run KyoubeAI's table and
# app tools on /mcp/kyoubeai. Check each marker is in the served code the
# expected number of times (capabilities.js has three: the loader, the refusal
# of the generic API tools and the tool lookup; routes/public-mcp.js two: the
# loader and the tool list; app.js one: the dispatch hand-over), that the three
# files still parse, and that the module loads for the runtime user. Without it
# the connector serves only the core's tools.
RUN test "$(grep -c 'kyoube-mcp' /app/server/dist/services/public-mcp/capabilities.js)" -eq 3 \
 && test "$(grep -c 'kyoube-mcp' /app/server/dist/routes/public-mcp.js)" -eq 2 \
 && test "$(grep -c 'kyoube-mcp' /app/server/dist/app.js)" -eq 1 \
 && cd /app/server && node --check dist/services/public-mcp/capabilities.js \
 && node --check dist/routes/public-mcp.js \
 && node --check dist/app.js \
 && gosu node node --input-type=module -e 'const m = await import("/opt/kyoube/core-patches/mcp-bridge.mjs"); if (typeof m.findTool !== "function") process.exit(1); console.log("mcp-bridge ok")'

# Work-object visibility (ten standing core patches above) imports
# /opt/kyoube/visibility/decide.mjs, copied in below with the rest of
# /opt/kyoube and checked there. Check each marker is in the served code the
# expected number of times (routes/issues.js has five: the search route's scope
# check and result filter, and the check on a person's unassigned task in the
# create, child and plan routes; app.js has the gate in front of the task and
# project routes; routes/attention.js has the Inbox filter; routes/companies.js
# has three: the check on a person's import target in the import preview, the
# import itself and the transfer preview) and that the six files still parse.
# Without the module every covered read is refused for operators and viewers.
RUN test "$(grep -c 'kyoube-visibility' /app/server/dist/services/authorization.js)" -eq 1 \
 && test "$(grep -c 'kyoube-visibility' /app/server/dist/realtime/live-events-ws.js)" -eq 1 \
 && test "$(grep -c 'kyoube-visibility' /app/server/dist/routes/issues.js)" -eq 5 \
 && test "$(grep -c 'kyoube-visibility' /app/server/dist/app.js)" -eq 1 \
 && test "$(grep -c 'kyoube-visibility' /app/server/dist/routes/attention.js)" -eq 1 \
 && test "$(grep -c 'kyoube-visibility' /app/server/dist/routes/companies.js)" -eq 3 \
 && cd /app/server && node --check dist/services/authorization.js \
 && node --check dist/realtime/live-events-ws.js \
 && node --check dist/routes/issues.js \
 && node --check dist/app.js \
 && node --check dist/routes/attention.js \
 && node --check dist/routes/companies.js

# Company deletion (a standing core patch above) asks for the users:manage_permissions grant
# (owners by default) or an instance admin before the core deletes a company. Check its marker is
# in the served company routes once and that they still parse. Without it any member but a viewer
# can delete a company.
RUN test "$(grep -c 'kyoube-company-delete' /app/server/dist/routes/companies.js)" -eq 1 \
 && cd /app/server && node --check dist/routes/companies.js

# An agent's tools (two standing core patches above) run only inside the agent's own run: the core's
# plugin tool route and its tool gateway session route refuse every person before they read the
# request. Check each marker is in its served routes file once and that the files still parse.
# Without them any member but a viewer can run an agent's tools, such as the Apps Data and
# connection tools and its connected MCP servers, as that agent.
RUN test "$(grep -c 'kyoube-tool-execute' /app/server/dist/routes/plugins.js)" -eq 1 \
 && cd /app/server && node --check dist/routes/plugins.js
RUN test "$(grep -c 'kyoube-tool-session' /app/server/dist/routes/tool-gateway.js)" -eq 1 \
 && cd /app/server && node --check dist/routes/tool-gateway.js

# An agent's API key authenticates as the agent, so only an owner or admin of its company, or an
# instance admin, may create one (standing core patch above). Check the marker is in the served
# agent routes once and that the file still parses. Without it any person who may manage agents,
# operators by default, can create a key and act as the agent.
RUN test "$(grep -c 'kyoube-agent-key' /app/server/dist/routes/agents.js)" -eq 1 \
 && cd /app/server && node --check dist/routes/agents.js

# Core 2026.1207.0 also makes an agent's key when a person connects an agent through the headless API
# or approves a CLI sign-in that asked for one; the same check guards both (standing core patch
# above). Check the marker is in each served file once and that both still parse.
RUN test "$(grep -c 'kyoube-agent-key-connect' /app/server/dist/services/headless-identity.js)" -eq 1 \
 && cd /app/server && node --check dist/services/headless-identity.js
RUN test "$(grep -c 'kyoube-agent-key-connect' /app/server/dist/services/board-auth.js)" -eq 1 \
 && cd /app/server && node --check dist/services/board-auth.js

# Operators do not set up agents (standing core patches above): the operator role's default grants
# and an old invitation's grants leave out the eight agent-setup permissions, and a role change on
# the members page takes them away (to operator) or gives the role's defaults at once (to admin or
# owner). Check the marker is in each served file once and that all three still parse. Without
# them an operator holds agents:create, agents:configure and the rest, and so sets the command an
# agent runs.
RUN test "$(grep -c 'kyoube-operator-setup:defaults' /app/server/dist/services/company-member-roles.js)" -eq 1 \
 && test "$(grep -c 'kyoube-operator-setup:invite' /app/server/dist/services/invite-grants.js)" -eq 1 \
 && test "$(grep -c 'kyoube-operator-setup:role' /app/server/dist/services/access.js)" -eq 1 \
 && cd /app/server && node --check dist/services/company-member-roles.js \
 && node --check dist/services/invite-grants.js \
 && node --check dist/services/access.js

# Deciding an agent's hire or join request needs permission to create agents, and an agent that
# joins through an invitation gets only the grants its sender could give (four standing core patches
# above): both approval routes (approve and reject, two markers), the join request approval and the
# plugin host's approvals.decide ask the core's decision for agents:create, and the join approval
# keeps of an operator's invitation only the grants the operator holds. Check the markers and that
# the three files still parse. Without them an operator who may read an approval can approve an
# agent's hire, or approve its join request, and so sets the agent up, and an operator's agent
# invitation can give its agent users:manage_permissions.
RUN test "$(grep -c 'kyoube-operator-setup:hire' /app/server/dist/routes/approvals.js)" -eq 2 \
 && test "$(grep -c 'kyoube-operator-setup:join' /app/server/dist/routes/access.js)" -eq 1 \
 && test "$(grep -c 'kyoube-operator-setup:agent-join-grants' /app/server/dist/routes/access.js)" -eq 1 \
 && test "$(grep -c 'kyoube-operator-setup:plugin-hire' /app/server/dist/services/plugin-host-services.js)" -eq 1 \
 && cd /app/server && node --check dist/routes/approvals.js \
 && node --check dist/routes/access.js \
 && node --check dist/services/plugin-host-services.js

# A person's company import creates or replaces agents only with permission to create or configure
# them, and writes company skills only with permission to create skills; the safe import route asks
# the same of a person and an instance admin for a new company (four standing core patches above):
# for a person the full import route passes importBundle three checks (agents:create,
# agents:configure, skills:create; none for a new company, which needs an instance admin) and the
# safe route two (agents:create, skills:create; it refuses "replace", so it updates no agent), and
# importBundle calls the agents:create check when the plan creates an agent, the agents:configure
# check when it replaces one and the skills:create check before it writes a company skill. Check
# each marker is once and that both files still parse.
# Without them an operator imports a bundle that creates or replaces agents or skills, and so sets
# what an agent runs.
RUN test "$(grep -c 'kyoube-operator-setup:import' /app/server/dist/routes/companies.js)" -eq 1 \
 && test "$(grep -c 'kyoube-operator-setup:safe-import' /app/server/dist/routes/companies.js)" -eq 1 \
 && test "$(grep -c 'kyoube-operator-setup:import-update' /app/server/dist/services/company-portability.js)" -eq 1 \
 && test "$(grep -c 'kyoube-operator-setup:import-skills' /app/server/dist/services/company-portability.js)" -eq 1 \
 && cd /app/server && node --check dist/routes/companies.js \
 && node --check dist/services/company-portability.js

# A person's change to company skills needs skills:create (one standing core patch above): the
# route's mutation check asks it after the core's platform decision. Check the marker is once and
# the file still parses. Without it an operator installs or edits a skill an agent then runs.
RUN test "$(grep -c 'kyoube-operator-setup:skills' /app/server/dist/routes/company-skills.js)" -eq 1 \
 && cd /app/server && node --check dist/routes/company-skills.js

# A person's approval or decline of a connected app's skill needs skills:create (one standing core
# patch above): the review check asks it after the core's platform decision. Check the marker is once
# and the file still parses. Without it an operator approves a skill that agents then run.
RUN test "$(grep -c 'kyoube-operator-setup:mcp-skills' /app/server/dist/routes/mcp-skills.js)" -eq 1 \
 && cd /app/server && node --check dist/routes/mcp-skills.js

# The onboarding seed's agent needs permission to create agents (one standing core patch above): a
# person's seed that names an agent is decided like creating one. Check the marker is once and the
# file still parses. Without it an operator creates or renames an agent through the seed.
RUN test "$(grep -c 'kyoube-operator-setup:onboarding' /app/server/dist/routes/onboarding-seed.js)" -eq 1 \
 && cd /app/server && node --check dist/routes/onboarding-seed.js

# The one-time cleanup (one standing core patch above): the start-up backfill first calls
# /opt/kyoube/core-patches/operator-setup.mjs, which leaves people who were operators before the
# update only the operator role's six permissions, once, and records that it ran in the core's
# database. Check the marker is once in the served backfill, that the file still parses, and that the
# module loads for the runtime user and exports the cleanup. If the cleanup fails or the module does
# not load, the server does not start.
RUN test "$(grep -c 'kyoube-operator-setup:cleanup' /app/server/dist/services/principal-access-compatibility.js)" -eq 1 \
 && cd /app/server && node --check dist/services/principal-access-compatibility.js \
 && gosu node node --input-type=module -e 'const m = await import("/opt/kyoube/core-patches/operator-setup.mjs"); if (typeof m.removeOperatorAgentSetupOnce !== "function") process.exit(1); console.log("operator-setup ok")'

# Inviting an agent needs permission to create agents (one standing core patch above): a person's
# invitation that lets an agent join ("agent", or "both", the API's default) is decided like
# creating an agent, on both routes that create one. Check the marker is once in routes/access.js
# and that the file still parses. Without it an operator invites an agent, files its join request
# and, once an owner or admin approves it, holds the agent's API key.
RUN test "$(grep -c 'kyoube-operator-setup:agent-invite' /app/server/dist/routes/access.js)" -eq 1 \
 && cd /app/server && node --check dist/routes/access.js

# New agents use the CLI adapters with the core's native runner on (one standing core patch above):
# the runner choice every new agent follows defaults to the harness's CLI adapter, and the runner
# stays offered. Check the marker is once in the served file and that it still parses. Without it
# a new Claude or Codex agent is created on the native runner.
RUN test "$(grep -c 'kyoube-cli-adapter-default' /app/server/dist/services/agent-runner-selection.js)" -eq 1 \
 && cd /app/server && node --check dist/services/agent-runner-selection.js

# Feedback votes stay on the instance (three standing core patches above): a vote is never queued
# for upload, the upload client is never built and the vote buttons never ask to share. Check the
# marker is once in each server file and three times in the UI (one per vote button component),
# that both server files still parse, and that the served client factory builds no client even
# with an export URL set. Without them a vote can send the agent's run log and session transcript
# to the core vendor.
RUN test "$(grep -c 'kyoube-feedback-share' /app/server/dist/services/feedback.js)" -eq 1 \
 && test "$(grep -c 'kyoube-feedback-share' /app/server/dist/services/feedback-share-client.js)" -eq 1 \
 && test "$(grep -o 'kyoube-feedback-share' /app/ui/dist/assets/*.js | wc -l)" -eq 3 \
 && cd /app/server && node --check dist/services/feedback.js \
 && node --check dist/services/feedback-share-client.js \
 && gosu node node --input-type=module -e 'const m = await import("/app/server/dist/services/feedback-share-client.js"); if (m.createFeedbackTraceShareClientFromConfig({ feedbackExportBackendUrl: "http://127.0.0.1:9" }) !== null) process.exit(1); console.log("feedback share off ok")'

# ---------------------------------------------------------------------------
# KyoubeAI theme ("Studio"): brand tokens, a skin aimed only at stable hooks
# (route links, ARIA labels, and the data-kyoube-* markers the Studio plugin
# renders), and a few display-text renames (Dashboard -> Home, the core's Apps
# breadcrumbs -> Plugins, dark by default). docker/theme/theme.mjs checks every
# rule, hook and token against this core before writing anything and fails
# the build naming what moved, so a core bump either keeps the design or stops
# here. It runs before the rebrand so the rebrand's asset re-hashing covers
# the theme's stylesheet. It is the second standing exception to "Never patch
# the core" (CONTRIBUTING.md): presentation only, re-applied on every build.
# Spec: docs/theme.md.
# ---------------------------------------------------------------------------
COPY --chown=node:node docker/theme/theme.mjs docker/theme/rules.mjs docker/theme/anchors.mjs docker/theme/theme.css docker/theme/boot.js /opt/kyoube/theme/
COPY --chown=node:node docker/theme/fonts /opt/kyoube/theme/fonts
RUN gosu node node /opt/kyoube/theme/theme.mjs --root /app --theme /opt/kyoube/theme --report \
 && grep -q '/assets/kyoube-theme.css' /app/ui/dist/index.html \
 && grep -q 'data-kyoube-shell' /app/ui/dist/index.html \
 && test -f /app/ui/dist/fonts/kyoube/InstrumentSerif-Regular-latin.woff2

# ---------------------------------------------------------------------------
# KyoubeAI branding. The upstream layer above says "Paperclip" in its UI
# bundle, server messages, agent skills and artwork; docker/rebrand/rebrand.mjs
# rewrites those surfaces in place (see docs/branding.md) and its verification
# (on unless --no-verify) fails this build if anything upstream changed shape: a
# moved lockup, a new display string the rule cannot classify, a dangling asset
# reference. It runs as `node` because /app is node-owned and
# nothing here should change ownership. --report leaves the counts in the log.
# ---------------------------------------------------------------------------
COPY --chown=node:node docker/brand /opt/kyoube/brand
COPY --chown=node:node docker/rebrand/rebrand.mjs /opt/kyoube/rebrand/rebrand.mjs
COPY --chown=node:node docker/rebrand/lib /opt/kyoube/rebrand/lib
RUN gosu node node /opt/kyoube/rebrand/rebrand.mjs --root /app --brand /opt/kyoube/brand --report \
 && grep -q '<title>KyoubeAI</title>' /app/ui/dist/index.html \
 && grep -qE '/assets/kyoube-theme-[0-9a-f]{8}\.css' /app/ui/dist/index.html \
 && test -f /app/ui/dist/kyoubeai-thinking.svg \
 && ! test -e /app/ui/dist/paperclip-thinking.svg \
 && ! ls /app/ui/dist/assets | grep -qE '^index-[A-Za-z0-9_-]{8}\.js$'

# ---------------------------------------------------------------------------
# Installable app and Web Push (docker/pwa, docs/mobile.md). Runs after the
# rebrand, on the built UI: the manifest becomes standalone (iOS only sends
# Web Push to a Home Screen app), the iOS meta tags are added, and one
# importScripts line loads KyoubeAI's push handlers into the core's own
# service worker. Every anchor is checked first; a core that changed sw.js,
# the manifest or the iOS title tag fails this build with the reason.
# ---------------------------------------------------------------------------
COPY --chown=node:node docker/pwa/pwa.mjs docker/pwa/kyoube-push-sw.js /opt/kyoube/pwa/
RUN gosu node node /opt/kyoube/pwa/pwa.mjs --root /app --pwa /opt/kyoube/pwa --report \
 && grep -q '"display": "standalone"' /app/ui/dist/site.webmanifest \
 && grep -q 'importScripts("/kyoube-push-sw.js")' /app/ui/dist/sw.js \
 && test -f /app/ui/dist/kyoube-push-sw.js

# Kyoube bootstrap CLI and plugin bundles. The dependency load checks run as `node` (the runtime
# user), not root: they are there to prove the deployed bundles load for the account that will
# actually run the plugin workers, and root can load files the `node` user cannot read.
#
# node-pty is the terminal plugin's prebuilt native binding. `pg` and `pgsql-ast-parser` are the
# apps plugin's runtime dependencies: its worker bundle keeps them external (docker/../build.mjs
# uses `packages: "external"`), so they must arrive through `pnpm deploy --prod` rather than the
# bundle. `migrations/0001_meta.sql` and `0002_apps.sql` are shipped via `package.json.files` and
# read at worker start by `runMetaMigrations`; without them the plugin installs but never reaches
# `ready`. The `window,"kyoube"` grep proves the apps UI bundle actually inlines the built
# `@kyoube/app-sdk` output (build.mjs's `define: { __KYOUBE_APP_SDK__ }`), not just its own code —
# that string is `Object.defineProperty(window, "kyoube", ...)` from the SDK's own runtime,
# minified. Every plugin's `dist/manifest.js` is then imported as the runtime user, as
# `kyoube ensure-plugins` and the host import it, from a real ES module (`--input-type=module`;
# in plain `-e` eval mode `require` is a global, and a manifest that inlined a CommonJS package,
# such as the Apps manifest built at d6666b3 with pg, would pass there and still fail at
# install with `Dynamic require of "events" is not supported`).
COPY --chown=node:node --from=kyoube-build /out/bootstrap /opt/kyoube/bootstrap
COPY --chown=node:node --from=kyoube-build /out/plugins /opt/kyoube/plugins
COPY --chown=node:node --from=kyoube-build /out/adapters /opt/kyoube/adapters
COPY --chown=node:node --from=kyoube-build /out/license /opt/kyoube/license
COPY --chown=node:node --from=kyoube-build /out/visibility /opt/kyoube/visibility
RUN gosu node node --input-type=module -e 'const m = await import("/opt/kyoube/visibility/decide.mjs"); for (const k of ["decideBoard", "liveEventFilter", "filterSearchResults", "filterAttention", "attentionCard", "routeGate", "coreLookups"]) if (typeof m[k] !== "function") process.exit(1); console.log("visibility ok")'
# The need-to-know decision starts a read nobody waits for only on the core's pooled database, never
# on a transaction (`outsideTransaction` in packages/visibility/src/core-entry.ts), and tells them
# apart by drizzle's shapes: `$client` on the database alone, `rollback` on a transaction alone.
# docker/visibility/handle-shape.mjs makes the core's own database with its `createDb` (loaded as
# the server loads it, through tsx) and a transaction and a savepoint through it, with no network
# and no database, and fails the build when either shape changed or the decision would take a
# transaction for the database. The mount adds nothing to the image.
RUN --network=none \
    --mount=type=bind,source=docker/visibility/handle-shape.mjs,target=/tmp/kyoube-check/handle-shape.mjs \
    cd /app && gosu node node --import ./server/node_modules/tsx/dist/loader.mjs /tmp/kyoube-check/handle-shape.mjs /opt/kyoube/visibility/decide.mjs /app/server
COPY docker/kyoube /usr/local/bin/kyoube
COPY docker/entrypoint.sh /usr/local/bin/kyoube-entrypoint.sh
RUN chmod +x /usr/local/bin/kyoube /usr/local/bin/kyoube-entrypoint.sh \
 && test -f /opt/kyoube/plugins/terminal/dist/ui/index.js \
 && gosu node sh -c 'node -e "require(\"/opt/kyoube/plugins/terminal/node_modules/@lydell/node-pty\"); console.log(\"node-pty ok\")"' \
 && test -f /opt/kyoube/plugins/apps/dist/manifest.js \
 && test -f /opt/kyoube/plugins/apps/dist/ui/index.js \
 && test -f /opt/kyoube/plugins/notify/dist/ui/index.js \
 && grep -q 'window,"kyoube"' /opt/kyoube/plugins/apps/dist/ui/index.js \
 && test -f /opt/kyoube/plugins/apps/migrations/0001_meta.sql \
 && test -f /opt/kyoube/plugins/apps/migrations/0002_apps.sql \
 && gosu node sh -c 'node -e "require(\"/opt/kyoube/plugins/apps/node_modules/pg\"); require(\"/opt/kyoube/plugins/apps/node_modules/pgsql-ast-parser\"); console.log(\"apps deps ok\")"' \
 && test -f /opt/kyoube/plugins/files/dist/manifest.js \
 && test -f /opt/kyoube/plugins/files/dist/ui/index.js \
 && test -f /opt/kyoube/plugins/studio/dist/manifest.js \
 && test -f /opt/kyoube/plugins/studio/dist/ui/index.js \
 && test -f /opt/kyoube/plugins/agent-rules/dist/manifest.js \
 && test -f /opt/kyoube/plugins/agent-rules/dist/worker.js \
 && gosu node sh -c 'node -e "require.resolve(\"/opt/kyoube/plugins/agent-rules/node_modules/@paperclipai/plugin-sdk/package.json\"); console.log(\"agent-rules deps ok\")"' \
 && test -f /opt/kyoube/plugins/license/dist/manifest.js \
 && test -f /opt/kyoube/plugins/license/dist/worker.js \
 && test -f /opt/kyoube/plugins/license/dist/ui/index.js \
 && gosu node node --input-type=module -e 'import { readdirSync } from "node:fs"; for (const p of readdirSync("/opt/kyoube/plugins")) { const m = await import(`/opt/kyoube/plugins/${p}/dist/manifest.js`); if (typeof m.default?.id !== "string" || m.default.id === "" || typeof m.default.version !== "string") throw new Error(`${p}: dist/manifest.js has no default export with an id and a version`); } console.log("plugin manifests ok")' \
 && gosu node node --input-type=module -e 'const m = await import("/opt/kyoube/license/enforce.mjs"); const r = await m.checkSeat({ countUsers: async () => 0 }); if (!r.ok || r.limit !== 5) process.exit(1); console.log("licence check ok")' \
 && gosu node node --input-type=module -e 'const m = await import("/opt/kyoube/adapters/antigravity/dist/index.js"); if (m.createServerAdapter().type !== "antigravity_local") process.exit(1); console.log("antigravity adapter ok")' \
 && test -f /opt/kyoube/adapters/antigravity/dist/ui-parser.js \
 && gosu node sh -c 'node -e "require(\"/opt/kyoube/bootstrap/node_modules/pg\"); console.log(\"bootstrap deps ok\")"' \
 && HOME=/tmp/build-home node /opt/kyoube/bootstrap/dist/kyoube.mjs --help >/dev/null \
 && rm -rf /tmp/build-home \
 && test -z "$(ls -A /kyoubeai)"

# Ruling P4-R39: telemetry off by default in the container environment: the
# server, the bootstrap CLI, agent runs and anything the entrypoint starts. A
# Terminal shell does not inherit this: the terminal plugin hands node-pty a
# closed environment it builds itself, so it sets the same two switches there
# (ruling P4-R42, plugins/kyoube-terminal/src/spawn-env.ts).
# Both are conventions rather than one product's switch: the upstream core's
# own telemetry client disables itself on DO_NOT_TRACK=1
# (packages/shared/src/telemetry/config.ts), and Claude Code reads
# DISABLE_TELEMETRY and DO_NOT_TRACK the same way. Harnesses people install are
# their own products; SECURITY.md's Telemetry section says what the core
# image's copies send. Nothing here claims the image is telemetry-free.
# DO_NOT_TRACK does not stop the core's feedback upload: the standing core
# patches feedback-share-off-* do (SECURITY.md, "Feedback votes stay on the
# instance"). The next two make the core's settings agree with them: the
# preference defaults to "not_allowed" (the core's operator default, applied
# at read time where nobody chose a value), and the AI feedback sharing
# section is hidden from the settings page, so nobody is offered a choice
# that does nothing. Here rather than in docker-compose.yml or the
# entrypoint: nothing in KyoubeAI sets either variable, so there is nothing
# to merge with, and the image's ENV reaches every installation on update
# without editing its .env. The core refuses to start on a malformed
# PAPERCLIP_SETTING_DEFAULTS.
ENV DO_NOT_TRACK=1 \
    DISABLE_TELEMETRY=1 \
    PAPERCLIP_SETTING_DEFAULTS='{"feedbackDataSharingPreference":"not_allowed"}' \
    PAPERCLIP_HIDDEN_SETTINGS=instance.general.feedbackDataSharingPreference

ARG KYOUBE_VERSION=dev
ENV KYOUBE_VERSION=${KYOUBE_VERSION} \
    KYOUBE_PLUGIN_ROOT=/opt/kyoube/plugins \
    HERMES_HOME=/kyoubeai/.hermes

# Absolute paths: /kyoubeai/.local/bin is first on PATH, and a node people
# install there (say, another version through npm) must not replace the
# server's own and stop it starting. docker/entrypoint.sh does the same for
# everything it runs before the server.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/kyoube-entrypoint.sh"]
CMD ["/usr/local/bin/node", "--import", "./server/node_modules/tsx/dist/loader.mjs", "server/dist/index.js"]

# Decision 1 of the core 2026.1117 bump plan: keep starting the server from
# server/dist/index.js through tsx. Upstream's own image now starts its
# self-contained bundle, `node server/dist-runtime/index.mjs`, but every
# server-side patch (docker/core-patches) and `kyoube doctor` target
# server/dist, so a container started from the bundle would run unpatched
# code. A RUN cannot read the CMD that precedes it, so this one bind-mounts the
# Dockerfile being built, docker/entrypoint.sh and docker-compose.yml and runs
# docker/check-start-path.sh on them: exactly one exec-form CMD naming
# server/dist/index.js, and no dist-runtime in the ENTRYPOINT/CMD lines, the
# entrypoint script or the compose file. The mounts add nothing to the image.
# It does NOT prove what runs: it reads source text only, so a wrapper or an
# override outside these files passes. The running container's command is
# proved by `kyoube doctor`'s `server entry` line and by the smoke.
RUN --mount=type=bind,source=docker/Dockerfile,target=/tmp/kyoube-check/Dockerfile \
    --mount=type=bind,source=docker/entrypoint.sh,target=/tmp/kyoube-check/entrypoint.sh \
    --mount=type=bind,source=docker/check-start-path.sh,target=/tmp/kyoube-check/check-start-path.sh \
    --mount=type=bind,source=docker-compose.yml,target=/tmp/kyoube-check/docker-compose.yml \
    cd /tmp/kyoube-check && sh check-start-path.sh Dockerfile entrypoint.sh docker-compose.yml
