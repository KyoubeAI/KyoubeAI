import { definePlugin, type PaperclipPlugin, type PluginContext, type PluginWorkspace } from "@paperclipai/plugin-sdk";
import type { PluginPerformActionContext } from "@paperclipai/plugin-sdk/protocol";
import { createPolicyReader, type PolicyReader } from "@kyoube/visibility";
import { RoleResolver } from "./auth.js";
import { FilesError } from "./errors.js";
import { WorkspaceFiles } from "./fs-service.js";
import { filesTabLink } from "./links.js";
import { handleFilesMcpRequest, type FilesMcpDeps } from "./mcp/api-routes.js";
import { PLUGIN_ID, PLUGIN_VERSION } from "./constants.js";
import { joinRelative, normalizeRelativePath, validateEntryName } from "./paths.js";
import { resolveSettings, type FilesSettings } from "./settings.js";
import { projectVisibleFor } from "./visibility.js";
import { judgeWorkspaceRoot, opensAsJudged, readKyoubeHome } from "./workspace-roots.js";

export interface FilesPluginDeps {
  now?: () => number;
  /** Test seam: the service bound to a resolved workspace root. */
  createFiles?: (root: string, opts: { maxReadBytes: number; maxWriteBytes: number }) => WorkspaceFiles;
  /** Test seam: where the visibility policy is read from (default: the app's policy files, re-checked every two seconds). */
  policyReader?: PolicyReader;
  /** Test seam: the KyoubeAI home, whose own folders are never opened (default: read once from the Kyoube config). */
  kyoubeHome?: () => Promise<string>;
}

type Params = Record<string, unknown>;

/** What the UI needs to know about one browsable folder of a project. */
export interface WorkspaceSummary {
  id: string;
  name: string;
  path: string;
  isPrimary: boolean;
  /** `managed` is the folder the core creates for a project with no configured workspace; `configured` is a workspace row's own path. */
  source: "managed" | "configured";
}

const KB = 1024;
const MB = 1024 * 1024;

function str(params: Params, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || value.length === 0) throw new FilesError("invalid", `${key} is required`);
  return value;
}

function optionalNumber(params: Params, key: string): number | null {
  const value = params[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new FilesError("invalid", `${key} must be a number`);
  return value;
}

/**
 * The host's company scope wins (the same rule as the terminal and apps
 * plugins): a caller-supplied `companyId` is only a fallback for a bridge call
 * the host did not scope; a different one alongside a host scope is a spoofing
 * attempt and is rejected outright.
 */
function companyOf(context: PluginPerformActionContext, params: Params): string {
  const claimed = typeof params.companyId === "string" && params.companyId.length > 0 ? params.companyId : null;
  if (context.companyId && claimed && claimed !== context.companyId) {
    throw new FilesError("invalid", "companyId does not match the authorized company scope");
  }
  const companyId = context.companyId ?? claimed;
  if (!companyId) throw new FilesError("invalid", "companyId is required");
  return companyId;
}

/** The two lookups of a project's folders the plugin asks the core for. */
export type ProjectFolders = Pick<PluginContext["projects"], "getPrimaryWorkspace" | "listWorkspaces">;

/** The Files tab's list of one folder is cut to this many entries; the answer says so (`cut`) and the tab says that more are not shown. */
export const TAB_LIST_MAX_ENTRIES = 2_000;

/** How long the core's answer about one project's folders serves every request about that project. */
export const WORKSPACE_MEMO_MS = 3_000;

async function primaryOf(projects: ProjectFolders, projectId: string, companyId: string): Promise<PluginWorkspace> {
  const primary = await projects.getPrimaryWorkspace(projectId, companyId);
  if (!primary) throw new FilesError("not_found", "project not found in this company");
  return primary;
}

function primarySummary(primary: PluginWorkspace): WorkspaceSummary | null {
  if (!primary.path) return null;
  return { id: primary.id, name: primary.name, path: primary.path, isPrimary: true, source: primary.id.endsWith(":managed") ? "managed" : "configured" };
}

async function foldersAfter(projects: ProjectFolders, primary: PluginWorkspace, projectId: string, companyId: string): Promise<WorkspaceSummary[]> {
  const out: WorkspaceSummary[] = [];
  const first = primarySummary(primary);
  if (first) out.push(first);
  const rows: PluginWorkspace[] = await projects.listWorkspaces(projectId, companyId);
  for (const row of rows) {
    if (row.id === primary.id || !row.path) continue;
    out.push({ id: row.id, name: row.name, path: row.path, isPrimary: false, source: "configured" });
  }
  return out;
}

/**
 * The folders of one project, as the plugin lets people browse them. The
 * primary entry is what `ctx.projects.getPrimaryWorkspace` reports, which is
 * the project's *effective* local folder: the configured primary workspace's
 * path when one exists, and otherwise the managed folder the core creates for
 * the project (`<instance>/projects/<companyId>/<projectId>/_default`) — the
 * same resolution the core's own run scheduler uses to pick an agent's working
 * directory, so what people see here is what agents work in. Any further
 * configured workspaces of the project come after it.
 */
export async function resolveWorkspaces(projects: ProjectFolders, projectId: string, companyId: string): Promise<WorkspaceSummary[]> {
  return foldersAfter(projects, await primaryOf(projects, projectId, companyId), projectId, companyId);
}

/**
 * The one folder a request opens: `folderId`, or the first of `resolveWorkspaces` when none is
 * named. When that is the primary and it has a path, the project's other workspaces are not
 * listed: the answer is the same without them.
 */
export async function resolveWorkspace(projects: ProjectFolders, projectId: string, companyId: string, folderId: string | null): Promise<WorkspaceSummary> {
  const primary = await primaryOf(projects, projectId, companyId);
  const first = primarySummary(primary);
  if (first && (!folderId || folderId === primary.id)) return first;
  const workspaces = await foldersAfter(projects, primary, projectId, companyId);
  const workspace = folderId ? workspaces.find((item) => item.id === folderId) : workspaces[0];
  if (!workspace) throw new FilesError("not_found", folderId ? "no such workspace in this project" : "this project has no folder");
  return workspace;
}

/**
 * The core's two lookups of a project's folders, each answer kept for WORKSPACE_MEMO_MS from when
 * it was asked and shared by every request about that project in that company within that time. An
 * answer names folders and decides nothing about who may open them, so it is the same for every
 * person: it is keyed by company and project alone, and every check of the person (role, need-to-know)
 * and of the folder itself (`judgeWorkspaceRoot`, `opensAsJudged`) still runs on each request. A
 * lookup that failed is not kept.
 */
export function rememberedFolders(projects: ProjectFolders, now: () => number): ProjectFolders {
  const kept = new Map<string, { at: number; value: Promise<unknown> }>();
  function remembered<T>(key: string, load: () => Promise<T>): Promise<T> {
    const at = now();
    const hit = kept.get(key);
    if (hit !== undefined && at - hit.at < WORKSPACE_MEMO_MS) return hit.value as Promise<T>;
    for (const [other, entry] of kept) if (at - entry.at >= WORKSPACE_MEMO_MS) kept.delete(other);
    const entry = { at, value: load() };
    kept.set(key, entry);
    entry.value.catch(() => {
      if (kept.get(key) === entry) kept.delete(key);
    });
    return entry.value;
  }
  return {
    getPrimaryWorkspace: (projectId, companyId) => remembered(JSON.stringify(["primary", companyId, projectId]), () => projects.getPrimaryWorkspace(projectId, companyId)),
    listWorkspaces: (projectId, companyId) => remembered(JSON.stringify(["list", companyId, projectId]), () => projects.listWorkspaces(projectId, companyId)),
  };
}

export function createFilesPlugin(deps: FilesPluginDeps): PaperclipPlugin {
  let ready = false;
  // `onApiRequest` runs outside `setup`, so what it needs is kept here, in this instance's closure.
  let mcpDeps: FilesMcpDeps | null = null;
  let warn: ((message: string, meta?: Record<string, unknown>) => void) | null = null;

  return definePlugin({
    async setup(ctx: PluginContext) {
      const roles = new RoleResolver(ctx.access.members, { now: deps.now });
      const createFiles = deps.createFiles ?? ((root, opts) => new WorkspaceFiles(root, opts));
      const policyReader = deps.policyReader ?? createPolicyReader();
      const folders = rememberedFolders(ctx.projects, deps.now ?? Date.now);
      // The config is rendered once at container start, so the home is read once.
      let home: Promise<string> | null = null;
      const kyoubeHome = () => (home ??= (deps.kyoubeHome ?? (() => readKyoubeHome()))());

      interface Authorized {
        companyId: string;
        userId: string;
        role: string;
        settings: FilesSettings;
        projectId: string;
        workspace: WorkspaceSummary;
        files: WorkspaceFiles;
      }

      /**
       * Every action goes through here. The actor comes from the host (never
       * from `params`), must be a signed-in user, and must hold a company role
       * in `readRoles` (or `writeRoles` for a mutation — checked against a
       * fresh read of the members API, so a demotion lands at once). A company
       * in need-to-know mode shows a restricted person only the projects their
       * groups list; the others are refused. The project must be in the host's
       * company scope, which `getPrimaryWorkspace` enforces by answering `null`
       * otherwise.
       */
      async function authorize(context: PluginPerformActionContext, params: Params, need: "read" | "write"): Promise<Authorized> {
        const companyId = companyOf(context, params);
        const actor = context.actor;
        if (actor.type !== "user" || !actor.userId) throw new FilesError("forbidden", "project files require a signed-in user");
        const projectId = str(params, "projectId");
        const wanted = typeof params.workspaceId === "string" && params.workspaceId.length > 0 ? params.workspaceId : null;
        return authorizePerson({ companyId, userId: actor.userId }, projectId, wanted, need);
      }

      /**
       * The checks behind both the Files tab and the assistant connections,
       * for a person already known to be a signed-in user of `companyId`.
       * Any non-viewer member or agent of the company may set a project's
       * local folder in the core, so the folder is judged as the disk resolves
       * it (`judgeWorkspaceRoot`): one that is not a plain absolute path, or
       * would open the server's own files or another project's, is refused
       * without naming it, and the service is opened on the resolved folder,
       * so what was judged is what is opened. The project is in `companyId`
       * (`getPrimaryWorkspace` answers only then); only its own managed folders
       * under the core's instance folder may be opened.
       */
      async function authorizePerson(person: { companyId: string; userId: string }, projectId: string, folderId: string | null, need: "read" | "write"): Promise<Authorized> {
        const { companyId, userId } = person;
        const settings = resolveSettings(await ctx.config.get(companyId));
        const role = await roles.assertAllowed(companyId, userId, need === "read" ? settings.readRoles : settings.writeRoles, need === "read" ? "browsing project files" : "changing project files", { fresh: need === "write" });
        if (!(await projectVisibleFor(policyReader, companyId, { userId, role }, projectId))) {
          throw new FilesError("forbidden", "this project is outside what you can see");
        }
        const workspace = await resolveWorkspace(folders, projectId, companyId, folderId);
        const refuse = (reason: string) => new FilesError("forbidden", `this project's folder is ${reason}, which project files never open; set the project's folder to one of its own`);
        const judged = await judgeWorkspaceRoot(workspace.path, await kyoubeHome(), companyId, projectId);
        if ("refused" in judged) throw refuse(judged.refused);
        if (!(await opensAsJudged(judged.root))) throw refuse("a path that changed while it was checked");
        const files = createFiles(judged.root, { maxReadBytes: settings.maxDownloadMb * MB, maxWriteBytes: settings.maxUploadMb * MB });
        return { companyId, userId, role, settings, projectId, workspace, files };
      }

      /**
       * One activity-log line per mutation: what and where, never content. It runs after the change
       * is made, so a log that refuses the line cannot undo it: the caller is still answered with
       * what changed and the operator is warned, as for a completed connection write (SECURITY.md,
       * "Connections"). Reads are not logged, so there is no read to hold back.
       */
      const audit = async (auth: Authorized, operation: string, target: string, extra: Record<string, unknown> = {}) => {
        const metadata = { operation, path: target, workspaceId: auth.workspace.id, userId: auth.userId, ...extra };
        try {
          await ctx.activity.log({
            companyId: auth.companyId,
            message: `Kyoube files: ${operation} ${target} in project folder ${auth.workspace.name}`,
            entityType: "project",
            entityId: auth.projectId,
            metadata,
          });
        } catch (error) {
          ctx.logger.warn("project-file change made but not recorded in the activity log", {
            ...metadata,
            companyId: auth.companyId,
            projectId: auth.projectId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };

      /** What the Files tab (and an assistant connection) may know about one project's folders for this person. */
      async function describeFolders(person: { companyId: string; userId: string }, projectId: string) {
        const { companyId, userId } = person;
        const settings = resolveSettings(await ctx.config.get(companyId));
        const role = await roles.resolveRole(companyId, userId);
        const mayRead = role !== null && settings.readRoles.includes(role);
        const canWrite = role !== null && settings.writeRoles.includes(role);
        // A person who may not browse, or whose groups do not include this
        // project, learns only that the tab is closed to them — not the
        // folder's path.
        const canRead = mayRead && (await projectVisibleFor(policyReader, companyId, { userId, role }, projectId));
        const workspaces = canRead ? await resolveWorkspaces(folders, projectId, companyId) : [];
        return {
          role,
          canRead,
          canWrite,
          limits: { maxEditableBytes: settings.maxEditableKb * KB, maxUploadBytes: settings.maxUploadMb * MB, maxDownloadBytes: settings.maxDownloadMb * MB },
          workspaces,
        };
      }

      ctx.actions.register("files.workspaces", async (params, context) => {
        const companyId = companyOf(context, params);
        const actor = context.actor;
        if (actor.type !== "user" || !actor.userId) throw new FilesError("forbidden", "project files require a signed-in user");
        return describeFolders({ companyId, userId: actor.userId }, str(params, "projectId"));
      });

      /**
       * The project behind a task, for the breadcrumb-bar button: the host's
       * global toolbar context carries no entity, so the button sends the
       * task reference from the URL (`BAP-12` or a UUID — `ctx.issues.get`
       * accepts both) and learns which project folder to dock. Answers, never
       * throws, for the cases where the button should simply not appear.
       */
      ctx.actions.register("files.locate", async (params, context) => {
        const companyId = companyOf(context, params);
        const actor = context.actor;
        if (actor.type !== "user" || !actor.userId) return { projectId: null, projectName: null, canRead: false };
        const settings = resolveSettings(await ctx.config.get(companyId));
        const role = await roles.resolveRole(companyId, actor.userId);
        const canRead = role !== null && settings.readRoles.includes(role);
        if (!canRead) return { projectId: null, projectName: null, canRead: false };
        const issueRef = typeof params.issueRef === "string" ? params.issueRef.trim() : "";
        if (!issueRef || issueRef.length > 200) return { projectId: null, projectName: null, canRead };
        const issue = await ctx.issues.get(issueRef, companyId);
        if (!issue || !issue.projectId) return { projectId: null, projectName: null, canRead };
        if (!(await projectVisibleFor(policyReader, companyId, { userId: actor.userId, role }, issue.projectId))) return { projectId: null, projectName: null, canRead };
        const project = await ctx.projects.get(issue.projectId, companyId);
        return { projectId: project?.id ?? null, projectName: project?.name ?? null, canRead };
      });

      ctx.actions.register("files.list", async (params, context) => {
        const auth = await authorize(context, params, "read");
        return auth.files.list(params.path, { maxEntries: TAB_LIST_MAX_ENTRIES });
      });

      ctx.actions.register("files.stat", async (params, context) => {
        const auth = await authorize(context, params, "read");
        return auth.files.stat(params.path);
      });

      ctx.actions.register("files.read", async (params, context) => {
        const auth = await authorize(context, params, "read");
        const encoding = params.encoding === "base64" ? "base64" : "utf8";
        // Text for the editor is bounded by `maxEditableKb`; raw bytes for a
        // download (or an image preview) by `maxDownloadMb`.
        const maxBytes = encoding === "utf8" ? auth.settings.maxEditableKb * KB : auth.settings.maxDownloadMb * MB;
        return auth.files.read(params.path, { encoding, maxBytes });
      });

      ctx.actions.register("files.write", async (params, context) => {
        const auth = await authorize(context, params, "write");
        const content = params.content;
        if (typeof content !== "string") throw new FilesError("invalid", "content must be a string");
        const path = normalizeRelativePath(params.path);
        // `mustCreate` is the editor's "Save as new" for a file deleted on disk: refused if it is back.
        const result = await auth.files.write(path, content, { encoding: "utf8", baseMtimeMs: optionalNumber(params, "baseMtimeMs"), mustExist: params.mustExist === true, mustCreate: params.mustCreate === true });
        await audit(auth, "saved", path, { size: result.size });
        return result;
      });

      ctx.actions.register("files.create", async (params, context) => {
        const auth = await authorize(context, params, "write");
        const dir = normalizeRelativePath(params.dir);
        const name = validateEntryName(params.name);
        const target = joinRelative(dir, name);
        const kind = params.kind === "dir" ? "dir" : "file";
        const result = kind === "dir" ? await auth.files.mkdir(target) : await auth.files.write(target, "", { mustCreate: true });
        await audit(auth, kind === "dir" ? "created folder" : "created file", target);
        return result;
      });

      ctx.actions.register("files.upload", async (params, context) => {
        const auth = await authorize(context, params, "write");
        const dir = normalizeRelativePath(params.dir);
        const name = validateEntryName(params.name);
        const target = joinRelative(dir, name);
        const result = await auth.files.write(target, str(params, "contentBase64"), { encoding: "base64", mustCreate: params.overwrite !== true });
        await audit(auth, "uploaded", target, { size: result.size });
        return result;
      });

      ctx.actions.register("files.rename", async (params, context) => {
        const auth = await authorize(context, params, "write");
        const from = normalizeRelativePath(params.path);
        const to = normalizeRelativePath(params.newPath);
        const result = await auth.files.rename(from, to);
        await audit(auth, "renamed", from, { to });
        return result;
      });

      ctx.actions.register("files.delete", async (params, context) => {
        const auth = await authorize(context, params, "write");
        const path = normalizeRelativePath(params.path);
        const result = await auth.files.remove(path, { recursive: params.recursive === true });
        await audit(auth, result.kind === "dir" ? "deleted folder" : "deleted", path);
        return { ok: true, ...result };
      });

      // The company's URL prefix for links, looked up once per company; a failed lookup means a bare link.
      const prefixes = new Map<string, string | null>();
      async function prefixOf(companyId: string): Promise<string | null> {
        if (prefixes.has(companyId)) return prefixes.get(companyId) ?? null;
        try {
          const prefix = (await ctx.companies.get(companyId))?.issuePrefix || null;
          prefixes.set(companyId, prefix);
          return prefix;
        } catch {
          return null;
        }
      }

      warn = (message, meta) => ctx.logger.warn(message, meta);
      mcpDeps = {
        version: PLUGIN_VERSION,
        async contextFor(person, args, need) {
          const auth = await authorizePerson(person, args.projectId, args.folderId ?? null, need);
          return {
            files: auth.files,
            settings: auth.settings,
            projectId: auth.projectId,
            folder: { id: auth.workspace.id, name: auth.workspace.name },
            link: filesTabLink(await prefixOf(person.companyId), auth.projectId),
            audit: (operation, target, extra) => audit(auth, operation, target, extra),
          };
        },
        async describeFolders(person, projectId) {
          const info = await describeFolders(person, projectId);
          // A server path is not for an assistant, nor a write permission for a project it may not see.
          return { ...info, canWrite: info.canWrite && info.canRead, workspaces: info.workspaces.map(({ path: _path, ...rest }) => rest) };
        },
      };

      ready = true;
      ctx.logger.info(`${PLUGIN_ID} worker ready`);
    },

    async onHealth() {
      return ready ? { status: "ok", message: `${PLUGIN_ID} ready` } : { status: "degraded", message: `${PLUGIN_ID} not ready` };
    },

    async onApiRequest(input) {
      const handlers = mcpDeps;
      if (!handlers) return { status: 503, body: { error: "plugin not ready" } };
      const response = await handleFilesMcpRequest(handlers, input, warn ?? undefined);
      if (response === null) return { status: 404, body: { error: `unknown route ${input.routeKey}`, code: "not_found" } };
      const outcome = (response.body as { outcome?: string } | null)?.outcome;
      if (outcome === "rejected") warn?.("project-file tool refused", { routeKey: input.routeKey, companyId: input.companyId });
      return response;
    },

    async onShutdown() {
      ready = false;
      mcpDeps = null;
    },
  });
}

