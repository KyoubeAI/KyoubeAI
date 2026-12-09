import path from "node:path";
import { definePlugin, type PaperclipPlugin, type PluginContext, type PluginLogger } from "@paperclipai/plugin-sdk";
import type { Pool } from "pg";
import { createPolicyReader, VISIBILITY_DIR, type PolicyReader } from "@kyoube/visibility";
import { RoleResolver, rulesTokenMatches, RULES_TOKEN_PATH, type KyoubeConfig } from "@kyoube/plugin-kit/worker";
import { actionRegistrar } from "./action-runtime.js";
import { handleApiRequest, handleRoute, ok } from "./api-routes.js";
import { registerAppActions } from "./apps/actions.js";
import { handleAppsApiRequest } from "./apps/api-routes.js";
import { AppService, type AppServiceDeps } from "./apps/service.js";
import { TaskService, type TaskServiceDeps } from "./tasks/service.js";
import { AppTaskStore } from "./tasks/store.js";
import { registerAppTools } from "./apps/tools.js";
import { handleDecisionsApiRequest } from "./decisions/api-routes.js";
import { handleGroupsApiRequest, keptMemberIds, liveAgentIds } from "./groups/api-routes.js";
import { AiColumnService } from "./decisions/columns.js";
import { SecretCache } from "./secrets/cache.js";
import { ProviderResolver, validateDecisionsConfig } from "./decisions/config.js";
import { asBackgroundWork, BackgroundAccess } from "./host-scope.js";
import { registerConnectionActions } from "./connections/actions.js";
import { handleConnectionsApiRequest } from "./connections/api-routes.js";
import { handleMcpApiRequest } from "./mcp/api-routes.js";
import { registerConnectionTools } from "./connections/tools.js";
import { validateConnectionsConfig } from "./connections/config.js";
import { ConnectionService, type ConnectionServiceDeps } from "./connections/service.js";
import { registerDecisionActions } from "./decisions/actions.js";
import { Guardrail } from "./decisions/guardrail-service.js";
import { purgeGuardrailHolds } from "./decisions/holds.js";
import { DecisionService, type DecisionServiceDeps } from "./decisions/service.js";
import { purgeDecisionData } from "./decisions/store.js";
import { registerDecisionTools } from "./decisions/tools.js";
import { DataError } from "./data/errors.js";
import { registerDataActions } from "./data/actions.js";
import { DataService, type DataServiceDeps, type MutationEvent } from "./data/service.js";
import { GroupService } from "./groups/service.js";
import { GroupStore } from "./groups/store.js";
import { registerGroupActions } from "./groups/actions.js";
import { fileLicenceGate, type LicenceGate } from "./groups/licence.js";
import { VisibilityWriter } from "./groups/visibility-writer.js";
import { dataIndexBuilds, startDataIndexes, type DataIndexBuilds, type DataIndexLog, type DataIndexOptions, type DataIndexRun } from "./db/data-indexes.js";
import { runMetaMigrations } from "./db/migrate.js";
import { createPool as defaultCreatePool } from "./db/pool.js";
import { FILL_JOB_KEY, PLUGIN_ID, PURGE_JOB_KEY, VISIBILITY_JOB_KEY } from "./manifest.js";
import { createSkillInstaller } from "./skills/install.js";
import { registerTools } from "./tools.js";

export interface AppsPluginDeps {
  loadKyoubeConfig: () => Promise<KyoubeConfig>;
  migrationsDir: string;
  createPool?: (url: string) => Pool;
  migrate?: (pool: Pool, dir: string) => Promise<unknown>;
  /** Test seam: the start-up build of the indexes older tables lack (default startDataIndexes). */
  startDataIndexes?: (pool: Pool, log: DataIndexLog, options: DataIndexOptions) => Promise<DataIndexRun>;
  createService?: (deps: DataServiceDeps) => DataService;
  createAppService?: (deps: AppServiceDeps) => AppService;
  createDecisionService?: (deps: DecisionServiceDeps) => DecisionService;
  createConnectionService?: (deps: ConnectionServiceDeps) => ConnectionService;
  createTaskService?: (deps: TaskServiceDeps) => TaskService;
  /** Whether this instance may manage groups; tests pass a fake, production reads the licence files. */
  licence?: LicenceGate;
  /** Where the kyoube CLI's rules token lives (ruling R18); tests point it at a temporary file. */
  rulesTokenPath?: string;
  /** Where the visibility policy files go (default VISIBILITY_DIR, the fixed path the core reads); tests point it at a temporary directory. */
  visibilityDir?: string;
  /** Test seam: where app tasks read the visibility policy from (default: the files above, re-checked every two seconds as the core does). */
  policyReader?: PolicyReader;
}

/**
 * Where the policy writer writes: always the fixed directory the core reads, unless a test says
 * otherwise. The core never looks under a different home, so a home other than /kyoubeai is warned
 * about rather than followed.
 */
export function visibilityPolicyDir(home: string, override?: string): { dir: string; warning: string | null } {
  const underHome = path.posix.join(home, "kyoube", "visibility");
  return {
    dir: override ?? VISIBILITY_DIR,
    warning: underHome === VISIBILITY_DIR ? null : `the kyoube home is ${home}, but the core reads the visibility policy from ${VISIBILITY_DIR}, so it is written there`,
  };
}

export function createAppsPlugin(deps: AppsPluginDeps): PaperclipPlugin {
  // Ruling P2-R5: `onApiRequest`, `onHealth` and `onShutdown` run outside
  // `setup`, so the pool, the service and the logger live in this plugin
  // instance's closure — never in a module-level singleton, which two plugin
  // instances in one process would share.
  let pool: Pool | null = null;
  let service: DataService | null = null;
  // Ruling P3-R8: the AppService lives beside the data service in this
  // closure — never in a module-level `currentApps`, which two plugin
  // instances in one process would share.
  let apps: AppService | null = null;
  // The group service lives here for the same reason (ruling P2-R5).
  let groups: GroupService | null = null;
  // Host handles the board-only group routes need; onApiRequest runs outside setup.
  let hostMembers: PluginContext["access"]["members"] | null = null;
  let hostAgents: PluginContext["agents"] | null = null;
  let hostRoles: RoleResolver | null = null;
  // The decision service lives in this closure for the same reason the other services do (ruling
  // P2-R5); `onConfigChanged` drops the cached keys from the secret cache it reads them through.
  let decisions: DecisionService | null = null;
  let backgroundAccess: BackgroundAccess | null = null;
  // One secret cache for every secret the plugin reads; never module-level, so each worker setup starts cold.
  let secretCache: SecretCache | null = null;
  // Every external API call (apps, agents, people) goes through this one service; same closure rule.
  let connectionService: ConnectionService | null = null;
  const requireConnections = (): ConnectionService => {
    if (!connectionService) throw new DataError("disabled", "connections are not available right now");
    return connectionService;
  };
  let logger: PluginLogger | null = null;
  // The start-up index build (src/db/data-indexes.ts), and the builds an AI column's add hands on;
  // both stopped before the pool is closed.
  let dataIndexes: DataIndexRun | null = null;
  let indexBuilds: DataIndexBuilds | null = null;
  // The skill import the `skills.install` route runs; lives here for the same
  // reason the services do (`onApiRequest` runs outside `setup`).
  let installSkillsForCompany: ((companyId: string) => Promise<unknown>) | null = null;

  return definePlugin({
    // One worker serves every company's config (typed-decisions provider per company).
    multiCompanyConfig: true,

    async onConfigChanged(_config, context) {
      // Config is read per call; only the cached key has to go so a rotated key is used at once.
      secretCache?.invalidate(context?.companyId ?? null);
      connectionService?.invalidate(context?.companyId ?? null);
      // The host has just rebuilt the companies it serves to work outside a request (any company's
      // save rebuilds them all), so the background work asks about every company again.
      backgroundAccess?.forget();
    },

    async onValidateConfig(config) {
      const errors = [...(validateDecisionsConfig(config).errors ?? []), ...(validateConnectionsConfig(config).errors ?? [])];
      return errors.length ? { ok: false, errors } : { ok: true };
    },

    async setup(ctx: PluginContext) {
      const config = await deps.loadKyoubeConfig();
      const dbPool = (deps.createPool ?? defaultCreatePool)(config.dataDatabaseUrl);
      pool = dbPool;
      logger = ctx.logger;
      await (deps.migrate ?? runMetaMigrations)(dbPool, deps.migrationsDir);
      // The caller's company role: the kit's reader (30 s cache per company). Ruling P4-R13: schema
      // changes, grant and settings changes, and an app's publish/rollback/archive take
      // `resolveFresh`, so a demotion or removal cannot be outrun by up to 30 seconds of cached
      // membership. Reads and row writes stay on `resolveRole`: they run far more often, and the same
      // staleness there costs at most one stale read or write.
      const roles = new RoleResolver(ctx.access.members);
      // What the host refused the plugin's background work: the settings read and the activity log.
      const access = new BackgroundAccess({ info: (message, meta) => ctx.logger.info(message, meta), warn: (message, meta) => ctx.logger.warn(message, meta) });
      backgroundAccess = access;
      /**
       * One summariser for both services, parameterised per service: a single line per mutation,
       * carrying counts and identifiers only — never row values, a manifest, or an app's source.
       *
       * `name` and `entityType` are what differ. A table changing and an app being published are
       * not the same kind of event and must not be filed as one: the feed is read (and filtered)
       * by entity, so a lifecycle row that claimed `kyoube_table` with no table would point at
       * nothing at all. `entityId` is what the event is *about* — the app's id for a lifecycle
       * change; for a data mutation the service names no entity of its own, so the mutated table
       * stands in, exactly as it always has.
       */
      const summariser = (name: "data" | "apps", entityType: string) => ({
        // A job's line (the purge's) for a company the host serves no background work is left out
        // after the first refusal; the plugin's own audit row and log line stay (BackgroundAccess).
        log: (event: MutationEvent) => access.call(event.companyId, "activity.log", () => ctx.activity.log({
            companyId: event.companyId,
            message: `Kyoube ${name}: ${event.summary}`,
            entityType,
            entityId: event.entityId ?? event.table ?? undefined,
            metadata: { operation: event.operation, actorKind: event.actor.kind, actorId: event.actor.id, runId: event.actor.runId ?? null },
          })),
        // Ruling P2-R23: the mutation already committed, so a failed activity
        // log must not fail the write — it is reported here instead of thrown.
        onError: (error: unknown, event: MutationEvent) =>
          ctx.logger.warn(`${name} activity log failed`, { companyId: event.companyId, operation: event.operation, error: String(error) }),
      });
      const dataActivity = summariser("data", "kyoube_table");
      const appsActivity = summariser("apps", "kyoube_app");
      const groupService = new GroupService({
        pool: dbPool,
        resolveUserRole: (companyId, userId, fresh) => (fresh ? roles.resolveFresh(companyId, userId) : roles.resolveRole(companyId, userId)),
        licence: deps.licence ?? fileLicenceGate(),
        listProjectIds: async (companyId) => new Set((await ctx.projects.list({ companyId })).map((project) => project.id)),
        // Active people only, roles lower-cased as RoleResolver does.
        listMembers: async (companyId) => (await ctx.access.members.list({ companyId }))
          .filter((m) => m.principalType === "user" && m.status === "active")
          .map((m) => ({ userId: m.principalId, role: m.membershipRole?.toLowerCase() ?? null })),
        // The writer is built just below; the hook only runs on a change, after setup.
        afterVisibilityChange: (companyId) => writeVisibility({ companyId }),
        onMutation: dataActivity.log,
        onMutationError: dataActivity.onError,
      });
      // The need-to-know policy files the core reads (docs/groups.md): on every change, at worker
      // start and on the five-minute job.
      const policyDir = visibilityPolicyDir(config.home, deps.visibilityDir);
      if (policyDir.warning) ctx.logger.warn(policyDir.warning, { home: config.home, dir: VISIBILITY_DIR });
      const visibilityWriter = new VisibilityWriter({
        store: new GroupStore(dbPool),
        dir: policyDir.dir,
        log: (message, meta) => ctx.logger.warn(message, meta),
      });
      // Never thrown out of setup, the job or a change (which has already committed): the next
      // change or job run writes again.
      const writeVisibility = async (meta: { companyId?: string } = {}) => {
        try {
          await visibilityWriter.write();
        } catch (error) {
          ctx.logger.warn("visibility policy write failed", { ...meta, error: String(error) });
        }
      };
      groups = groupService;
      hostMembers = ctx.access.members;
      hostAgents = ctx.agents;
      hostRoles = roles;
      const indexLog: DataIndexLog = { info: (message, meta) => ctx.logger.info(message, meta), warn: (message, meta) => ctx.logger.warn(message, meta) };
      const builds = dataIndexBuilds(dbPool, indexLog);
      indexBuilds = builds;
      const dataService = (deps.createService ?? ((serviceDeps) => new DataService(serviceDeps)))({
        pool: dbPool,
        indexBuilds,
        // Ruling P4-R13: a schema, grant or settings change asks the host again; everything else
        // takes the 30 s cache.
        resolveUserRole: (companyId, userId, fresh) => (fresh ? roles.resolveFresh(companyId, userId) : roles.resolveRole(companyId, userId)),
        onMutation: dataActivity.log,
        onMutationError: dataActivity.onError,
        groupLevels: (companyId, userId) => groupService.levelsForUser(companyId, userId),
        log: (message, meta) => ctx.logger.warn(message, meta),
      });
      service = dataService;
      const cache = new SecretCache({
        resolve: (ref, companyId, configPath) => ctx.secrets.resolve(ref as never, { companyId, configPath }),
      });
      secretCache = cache;
      const providerResolver = new ProviderResolver({
        cache,
        getConfig: (companyId) => ctx.config.get(companyId),
        background: access,
      });
      const decisionService = (deps.createDecisionService ?? ((decisionDeps) => new DecisionService(decisionDeps)))({
        pool: dbPool,
        data: dataService,
        providers: providerResolver,
        // Host-side fetch: the core resolves DNS, refuses private addresses and traces the call.
        fetch: (url, init) => ctx.http.fetch(url, init),
        onActivity: (event) => access.call(event.companyId, "activity.log", () => ctx.activity.log({
          companyId: event.companyId,
          message: `Kyoube decisions: ${event.summary}`,
          entityType: "kyoube_decision",
          entityId: event.entityId,
          metadata: { surface: event.surface, via: event.via, actorKind: event.actor.kind, actorId: event.actor.id, runId: event.actor.runId ?? null },
        })),
        onActivityError: (error, event) => ctx.logger.warn("decisions activity log failed", { companyId: event.companyId, surface: event.surface, error: String(error) }),
        log: (message, meta) => ctx.logger.warn(message, meta),
      });
      decisions = decisionService;
      registerDecisionTools(ctx, decisionService);
      // The guardrail on risky agent actions: one instance, handed to both services, so every
      // agent path (REST, tools, actions) is checked the same way and none can bypass it.
      const guardrail = new Guardrail({
        pool: dbPool,
        decisions: decisionService,
        issues: {
          get: (issueId, companyId) => ctx.issues.get(issueId, companyId),
          requestConfirmation: (issueId, interaction, companyId) => ctx.issues.requestConfirmation(issueId, interaction, companyId),
          listInteractions: (issueId, companyId) => ctx.issues.listInteractions(issueId, companyId),
        },
        agentName: async (agentId, companyId) => (await ctx.agents.get(agentId, companyId))?.name ?? null,
        log: (message, meta) => ctx.logger.warn(message, meta),
      });
      dataService.attach({ guardAgentAction: guardrail.check });
      // App tasks (docs/app-tasks.md): the issue is created as the person using the app, after the
      // core's own assignment decision for that person and agent.
      const taskStore = new AppTaskStore(dbPool);
      // Company → issue prefix, for the task link; kept for the worker's life (prefixes don't change).
      const issuePrefixes = new Map<string, string>();
      const taskUrl = async (companyId: string, issue: { id: string; identifier?: string | null }): Promise<string> => {
        // Never throws: the link is built after the task has committed, so a failed lookup must not
        // fail the start. Without a prefix, the bare issue path still opens the task.
        try {
          let prefix = issuePrefixes.get(companyId);
          if (prefix === undefined) {
            const found = (await ctx.companies.get(companyId))?.issuePrefix;
            if (typeof found === "string" && found.length > 0) {
              prefix = found;
              issuePrefixes.set(companyId, found);
            }
          }
          if (prefix) return `/${encodeURIComponent(prefix)}/issues/${encodeURIComponent(issue.identifier ?? issue.id)}`;
          ctx.logger.warn("company has no issue prefix; app task links use the issue id", { companyId });
        } catch (error) {
          ctx.logger.warn("company issue prefix lookup failed; app task links use the issue id", { companyId, error: String(error) });
        }
        return `/issues/${encodeURIComponent(issue.id)}`;
      };
      const taskService = (deps.createTaskService ?? ((taskDeps) => new TaskService(taskDeps)))({
        store: taskStore,
        issues: {
          // No `surfaceVisibility`: a normal task, not a plugin operation. Its origin is `plugin:kyoube.apps`,
          // so core 2026.1117.0 counts it as agent-created and its task lists hide it unless "Show
          // agent-created tasks" is on (a UI filter; the API lists it by default, and `get` by id ignores it).
          create: (input) => ctx.issues.create({
            companyId: input.companyId, title: input.title, description: input.description, status: input.status,
            assigneeAgentId: input.assigneeAgentId, actor: { actorUserId: input.actor.actorUserId },
          }),
          get: (issueId, companyId) => ctx.issues.get(issueId, companyId),
          update: (issueId, patch, companyId, actor) => ctx.issues.update(issueId, { status: patch.status }, companyId, { actorUserId: actor.actorUserId }),
          requestWakeup: (issueId, companyId, opts) => ctx.issues.requestWakeup(issueId, companyId, { reason: opts.reason, actorUserId: opts.actorUserId }),
          listComments: async (issueId, companyId) => (await ctx.issues.listComments(issueId, companyId)).map((comment) => ({
            body: comment.body, authorType: comment.authorType, authorAgentId: comment.authorAgentId, createdAt: comment.createdAt, deletedAt: comment.deletedAt ?? null,
          })),
        },
        // The host looks the person's membership up itself; the board actor only names them.
        previewAssignment: (companyId, userId, agentId) => ctx.authorization.policies.previewAssignment({
          companyId, actor: { type: "board", userId, companyIds: [companyId] }, target: { assigneeAgentId: agentId },
        }),
        agent: (companyId, agentId) => ctx.agents.get(agentId, companyId),
        levelFor: (companyId, actor) => dataService.levelFor(companyId, actor),
        readRow: (companyId, actor, table, rowId) => dataService.get(companyId, actor, table, rowId),
        resolveUserRole: (companyId, userId, fresh) => (fresh ? roles.resolveFresh(companyId, userId) : roles.resolveRole(companyId, userId)),
        taskUrl,
        // The policy this worker writes and the core reads: the host reads tasks as the plugin, so
        // the core's need-to-know never reaches what the task handlers answer a person.
        policy: deps.policyReader ?? createPolicyReader({ dir: policyDir.dir }),
        log: (message, meta) => ctx.logger.warn(message, meta),
      });
      // The apps service resolves every caller's level through this same
      // DataService, so an app can only ever narrow its viewer's access.
      const appService = (deps.createAppService ?? ((appDeps) => new AppService(appDeps)))({
        pool: dbPool,
        data: dataService,
        decisions: decisionService,
        // The connection service is built just below; calls only happen after setup finishes.
        connections: {
          status: (companyId) => requireConnections().status(companyId),
          call: (companyId, actor, name, raw, via, guard) => requireConnections().call(companyId, actor, name, raw, via, guard),
        },
        onMutation: appsActivity.log,
        onMutationError: appsActivity.onError,
        hiddenApps: (companyId, userId) => groupService.hiddenApps(companyId, userId),
        guardAgentAction: guardrail.check,
        tasks: taskService,
        taskStore,
        agents: { list: async (companyId) => (await ctx.agents.list({ companyId })).map((agent) => ({ id: agent.id, name: agent.name, status: agent.status })) },
        log: (message, meta) => ctx.logger.warn(message, meta),
      });
      apps = appService;
      // Connections: the same secret cache, the same guard and the same level rules as everything else.
      connectionService = (deps.createConnectionService ?? ((connectionDeps) => new ConnectionService(connectionDeps)))({
        pool: dbPool,
        getConfig: (companyId) => ctx.config.get(companyId),
        secrets: cache,
        // Host-side fetch: the core refuses private addresses, never follows redirects and stops at 30 s.
        fetch: (url, init) => ctx.http.fetch(url, init),
        levelFor: (companyId, actor) => dataService.levelFor(companyId, actor),
        resolveUserRole: (companyId, userId, fresh) => (fresh ? roles.resolveFresh(companyId, userId) : roles.resolveRole(companyId, userId)),
        guardAgentAction: guardrail.check,
        onActivity: async (event) => {
          try {
            await ctx.activity.log({
              companyId: event.companyId,
              message: `Kyoube connections: ${event.summary}`,
              entityType: "kyoube_connection",
              entityId: event.connection,
              metadata: { actorKind: event.actor.kind, actorId: event.actor.id, runId: event.actor.runId ?? null },
            });
          } catch (error) {
            // The call already happened; a failed activity log is reported, never thrown.
            ctx.logger.warn("connections activity log failed", { companyId: event.companyId, error: String(error) });
          }
        },
        // Audit and activity failures the call survives (ruling R9): ids only, never contents.
        log: (message, meta) => ctx.logger.warn(message, meta),
      });
      // AI columns (docs/decisions.md). DataService gets them late, through attach(), because
      // DecisionService depends on DataService. Built here, outside any host invocation: its
      // background fills run in the context it was built in (AiColumnService.detached). Built
      // lazily inside a request, a fill an action starts would be refused once the action returns
      // (tests/unit/plugin.spec.ts, "runs a fill an action started outside the action's invocation").
      const aiColumns = new AiColumnService({
        pool: dbPool,
        data: dataService,
        decisions: decisionService,
        providerName: async (companyId) => (await providerResolver.settings(companyId).catch(() => null))?.provider ?? null,
        log: (message, meta) => ctx.logger.warn(message, meta),
      });
      dataService.attach({ aiColumns: aiColumns.hooks() });

      registerTools(ctx, dataService);
      registerAppTools(ctx, appService);
      registerConnectionTools(ctx, requireConnections());

      // ---- UI reads and actions (actor supplied by the host; src/action-runtime.ts) ----
      const action = actionRegistrar(ctx);
      const skills = createSkillInstaller(ctx);
      installSkillsForCompany = skills.installAndRefresh;
      ctx.events.on("company.created", async (event) => {
        await skills.ensureOnce(event.companyId);
      });
      registerDataActions(ctx, action, { dataService, skills });
      registerGroupActions(ctx, action, { groupService, dataService, appService });
      registerAppActions(action, { appService });
      registerConnectionActions(ctx, action, { appService, dataService, roles, requireConnections });
      registerDecisionActions(action, { decisionService });

      // ---- maintenance ----
      // Jobs run with no host invocation, as background work (src/host-scope.ts).
      ctx.jobs.register(PURGE_JOB_KEY, () => asBackgroundWork(async () => {
        const companies = await dbPool.query<{ company_id: string }>("SELECT company_id FROM kyoube_meta.companies");
        for (const row of companies.rows) {
          // One company's broken schema must not cancel the nightly sweep for
          // every company after it, so each purge is isolated.
          try {
            // `purgeTrash` runs under the plugin-internal system actor (see
            // `systemActor()` in data/service.ts); no external actor reaches it.
            const result = await dataService.purgeTrash(row.company_id);
            if (result.droppedTables.length + result.droppedColumns.length > 0) ctx.logger.info("purged trash", { companyId: row.company_id, ...result });
            const orphans = await aiColumns.purgeOrphans(row.company_id);
            if (orphans > 0) ctx.logger.info("purged AI cells of deleted rows", { companyId: row.company_id, cells: orphans });
          } catch (error) {
            ctx.logger.error("purge failed", { companyId: row.company_id, error: String(error) });
          }
        }
        try {
          const purged = await purgeDecisionData(dbPool);
          if (purged.decisions + purged.usage > 0) ctx.logger.info("purged old decision log rows", purged);
          const holds = await purgeGuardrailHolds(dbPool);
          if (holds > 0) ctx.logger.info("purged expired guardrail holds", { holds });
        } catch (error) {
          ctx.logger.error("decision log purge failed", { error: String(error) });
        }
      }));
      ctx.jobs.register(FILL_JOB_KEY, () => asBackgroundWork(async () => {
        const reports = await aiColumns.runJob();
        const decided = reports.reduce((sum, report) => sum + report.decided, 0);
        if (decided > 0) ctx.logger.info("filled AI columns", { companies: reports.length, decided });
      }));
      ctx.jobs.register(VISIBILITY_JOB_KEY, () => asBackgroundWork(() => writeVisibility()));

      await writeVisibility();
      // Tables made before the plugin indexed them itself get their indexes now, in the background;
      // a start with none missing costs two reads. Never fails the start (see startDataIndexes).
      // Through the builds' gate, so a schema change on a table waits for the run's build of it too.
      dataIndexes = await (deps.startDataIndexes ?? startDataIndexes)(dbPool, indexLog, { gate: builds.gate });
      ctx.logger.info(`${PLUGIN_ID} worker ready`);
    },

    async onApiRequest(input) {
      // Ruling P3-R8: both halves of the surface are served from this closure
      // and both answer 503 until setup has run — with one body, since the
      // caller of an `/apps` route was never asking for "the data service".
      const dataService = service;
      const appService = apps;
      const decisionService = decisions;
      if (!dataService || !appService || !decisionService) return { status: 503, body: { error: "plugin not ready" } };
      // Ruling P2-R24: the raw error stays out of the response; the operator log
      // gets it instead (via the logger captured during `setup`).
      const log = logger;
      const onError = log ? (message: string, meta?: Record<string, unknown>) => log.error(message, meta) : undefined;
      const groupService = groups;
      const members = hostMembers;
      const agentsHost = hostAgents;
      const roleHost = hostRoles;
      if (groupService && members && agentsHost && roleHost) {
        const handled = await handleGroupsApiRequest(groupService, input, {
          listUserIds: (c) => keptMemberIds(members, c),
          listAgentIds: (c) => liveAgentIds(agentsHost, c),
          resolveRoleFresh: (c, u) => roleHost.resolveFresh(c, u),
          rulesTokenMatches: (presented) => rulesTokenMatches(deps.rulesTokenPath ?? RULES_TOKEN_PATH, presented),
        }, onError);
        if (handled) return handled;
      }
      if (input.routeKey === "skills.install") {
        // Declared `auth: "board"`, which the host enforces before the request
        // reaches this worker (a board key arrives here as a user actor);
        // an agent is refused again so a mis-declared route could never let an
        // agent run the import.
        return handleRoute(input, async ({ companyId }) => {
          const install = installSkillsForCompany;
          if (!install) return { status: 503, body: { error: "plugin not ready" } };
          try {
            return ok(await install(companyId));
          } catch (error) {
            // Ruling P2-R24 applies here too: the raw error goes to the operator log, not the caller.
            onError?.("skill install failed", { companyId, error: String(error) });
            return { status: 500, body: { error: "error: skill install failed", code: "error" } };
          }
        }, { agentRefusal: "forbidden: board access required", requireActorId: false, failure: "skill install failed", log: onError });
      }
      // A person's assistant (the core's `/mcp/kyoubeai` bridge) runs the data
      // and app tools as that person. A refused tool call is ordinary, so it logs
      // at warn, as the agent tool path does.
      if (input.routeKey.startsWith("mcp.")) {
        const onWarn = log ? (message: string, meta?: Record<string, unknown>) => log.warn(message, meta) : undefined;
        return (await handleMcpApiRequest({ data: dataService, apps: appService }, input, onWarn))!;
      }
      // The apps dispatcher answers every `apps.*` route and returns null for
      // anything else, so a data route falls through untouched.
      if (input.routeKey.startsWith("connections.")) {
        const connectionsNow = connectionService;
        if (!connectionsNow) return { status: 503, body: { error: "plugin not ready" } };
        return (await handleConnectionsApiRequest(connectionsNow, input, onError))!;
      }
      return (await handleAppsApiRequest(appService, input, onError))
        ?? (await handleDecisionsApiRequest(decisionService, input, onError))
        ?? handleApiRequest(dataService, input, onError);
    },

    async onHealth() {
      // A worker whose `setup` has not finished (or has shut down) has nothing
      // to serve — `onApiRequest` answers 503 — so it must not report `ok`. The
      // pool is assigned before the migrations run, hence all three are checked.
      if (!pool || !service || !apps || !decisions) return { status: "degraded", message: `${PLUGIN_ID} not ready` };
      try {
        await pool.query("SELECT 1");
        return { status: "ok", message: `${PLUGIN_ID} ready` };
      } catch (error) {
        return { status: "error", message: error instanceof Error ? error.message : String(error) };
      }
    },

    async onShutdown() {
      try {
        // First: a build in progress has a connection of its own, outside the pool, closed here.
        await dataIndexes?.stop();
        await indexBuilds?.stop();
        await pool?.end();
      } finally {
        dataIndexes = null;
        indexBuilds = null;
        // Cleared even when `end()` rejects: a dying pool must never stay
        // reachable through `onApiRequest`/`onHealth`.
        pool = null;
        service = null;
        apps = null;
        decisions = null;
        backgroundAccess = null;
        secretCache = null;
        connectionService = null;
        logger = null;
        installSkillsForCompany = null;
        hostMembers = null;
        hostAgents = null;
        groups = null;
      }
    },
  });
}
