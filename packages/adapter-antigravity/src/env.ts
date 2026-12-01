import os from "node:os";
import path from "node:path";
import { resolveAntigravityHome } from "./skills.js";
import { asNonEmptyString, asObject } from "./values.js";
import type { AdapterExecutionContext, AdapterRuntimeToolAccess } from "./types.js";

// The server's own database and auth secrets never reach a process this adapter starts (the
// agent and agy still run as the server's user, but they are not handed these). One rule for
// every spawn site: the run, the model list and the environment test.
const SERVER_ONLY_ENV_KEY =
  /^(DATABASE_URL|KYOUBE_DATABASE_URL|KYOUBE_BOARD_API_KEY|BETTER_AUTH_.*|POSTGRES_.*)$/i;

export function isServerOnlyEnvKey(key: string): boolean {
  return SERVER_ONLY_ENV_KEY.test(key);
}

/** The server's environment as a child process may inherit it. */
export function inheritableServerEnv(
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (typeof v === "string" && !isServerOnlyEnvKey(k)) out[k] = v;
  }
  return out;
}

/** The PATH searched when the server has none. */
const DEFAULT_SEARCH_PATH = "/usr/local/bin:/opt/homebrew/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * The PATH every process this adapter starts searches (the run, the model list and the environment
 * test): `<home>/.local/bin`, where `kyoube harness install agy` puts agy, then the server user's own
 * `~/.local/bin`, then the server's PATH or a default when it has none. An empty entry is dropped,
 * since POSIX reads one as the current folder.
 */
export function antigravitySearchPath(home: string): string {
  const localBin = path.join(home, ".local", "bin");
  const userLocalBin = path.join(os.homedir(), ".local", "bin");
  const basePath = process.env.PATH ?? DEFAULT_SEARCH_PATH;
  return [localBin, userLocalBin, basePath].filter(Boolean).join(path.delimiter);
}

export function buildPaperclipEnv(agent: { id: string; companyId: string }): Record<string, string> {
  const resolveHostForUrl = (rawHost: string): string => {
    const host = rawHost.trim();
    if (!host || host === "0.0.0.0" || host === "::") return "localhost";
    if (host.includes(":") && !host.startsWith("[") && !host.endsWith("]")) return `[${host}]`;
    return host;
  };
  const runtimeHost = resolveHostForUrl(
    process.env.PAPERCLIP_LISTEN_HOST ?? process.env.HOST ?? "localhost",
  );
  const runtimePort = process.env.PAPERCLIP_LISTEN_PORT ?? process.env.PORT ?? "3100";
  const apiUrl =
    process.env.PAPERCLIP_API_URL ??
    process.env.PAPERCLIP_RUNTIME_API_URL ??
    `http://${runtimeHost}:${runtimePort}`;
  return {
    PAPERCLIP_AGENT_ID: agent.id,
    PAPERCLIP_COMPANY_ID: agent.companyId,
    PAPERCLIP_API_URL: apiUrl,
  };
}

export function buildRuntimeToolsEnv(
  access: AdapterRuntimeToolAccess | null | undefined,
): Record<string, string> {
  if (!access) return {};
  return {
    PAPERCLIP_RUNTIME_TOOLS_MCP_URL: access.mcpEndpoint,
    PAPERCLIP_RUNTIME_TOOLS_TOKEN: access.bearerToken,
    PAPERCLIP_RUNTIME_TOOLS_EXPIRES_AT: access.expiresAt,
    PAPERCLIP_RUNTIME_TOOLS_CONNECTIONS_SEARCH_URL: access.rest.connectionsSearch,
    PAPERCLIP_RUNTIME_TOOLS_CONNECTION_REQUEST_URL: access.rest.connectionRequest,
    PAPERCLIP_RUNTIME_TOOLS_AVAILABLE: access.tools.join(","),
    PAPERCLIP_RUNTIME_TOOLS_GUIDANCE: access.guidance,
  };
}

/** The environment a run hands agy, the folder it runs in and the PATH searched for it. */
export interface RunEnv {
  env: Record<string, string>;
  /** The server's variables as the run inherits them, before the run's own are added. */
  inheritedEnv: Record<string, string>;
  workspaceCwd: string;
  searchPath: string;
}

/**
 * Builds the run's environment. In order, a later step winning: the server's environment without
 * its PAPERCLIP_* variables (but for the runtime API URL and listen host and port) and its own secrets;
 * the agent's ids and the API URL; runtime tools; the workspace; the agent's own env (never the API
 * key or the wake payload, and no PAPERCLIP_* variable already set); the run id and the run's own API
 * key; the task, wake reason and comment; and last PATH, TERM and NO_BROWSER.
 */
export function buildRunEnv(ctx: AdapterExecutionContext, config: Record<string, unknown>): RunEnv {
  const context = asObject(ctx.context);
  const mergedPath = antigravitySearchPath(resolveAntigravityHome(config));

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== "string") continue;
    if (
      k.startsWith("PAPERCLIP_") &&
      k !== "PAPERCLIP_RUNTIME_API_URL" &&
      k !== "PAPERCLIP_LISTEN_HOST" &&
      k !== "PAPERCLIP_LISTEN_PORT"
    ) {
      continue;
    }
    if (isServerOnlyEnvKey(k)) continue;
    env[k] = v;
  }
  const inheritedEnv = { ...env };

  Object.assign(env, buildPaperclipEnv(ctx.agent));
  Object.assign(env, buildRuntimeToolsEnv(ctx.runtimeTools));

  const workspaceObj = asObject(context.paperclipWorkspace);
  // As the upstream local adapters (Claude's among them): the core's workspace wins over
  // config.cwd, except that an agent's own home folder gives way to a configured folder.
  const configuredCwd = asNonEmptyString(config.cwd);
  const coreWorkspaceCwd =
    asNonEmptyString(workspaceObj.source) === "agent_home" && configuredCwd
      ? undefined
      : asNonEmptyString(workspaceObj.cwd) || asNonEmptyString(context.workspaceCwd);
  const workspaceCwd =
    coreWorkspaceCwd || configuredCwd || asNonEmptyString(config.workspaceDir) || process.cwd();

  const workspaceMappings: Array<[string, string | null]> = [
    ["PAPERCLIP_WORKSPACE_CWD", workspaceCwd],
    ["PAPERCLIP_WORKSPACE_SOURCE", asNonEmptyString(workspaceObj.source) ?? asNonEmptyString(context.workspaceSource)],
    ["PAPERCLIP_WORKSPACE_STRATEGY", asNonEmptyString(workspaceObj.strategy) ?? asNonEmptyString(context.workspaceStrategy)],
    ["PAPERCLIP_WORKSPACE_ID", asNonEmptyString(workspaceObj.workspaceId) ?? asNonEmptyString(context.workspaceId)],
    ["PAPERCLIP_WORKSPACE_REPO_URL", asNonEmptyString(workspaceObj.repoUrl) ?? asNonEmptyString(context.workspaceRepoUrl)],
    ["PAPERCLIP_WORKSPACE_REPO_REF", asNonEmptyString(workspaceObj.repoRef) ?? asNonEmptyString(context.workspaceRepoRef)],
    ["PAPERCLIP_WORKSPACE_BRANCH", asNonEmptyString(workspaceObj.branchName) ?? asNonEmptyString(context.workspaceBranch)],
    ["PAPERCLIP_WORKSPACE_WORKTREE_PATH", asNonEmptyString(workspaceObj.worktreePath) ?? asNonEmptyString(context.workspaceWorktreePath)],
    ["AGENT_HOME", asNonEmptyString(context.agentHome)],
  ];
  for (const [key, val] of workspaceMappings) {
    if (val) env[key] = val;
  }

  if (Array.isArray(context.paperclipWorkspaces) && context.paperclipWorkspaces.length > 0) {
    env.PAPERCLIP_WORKSPACES_JSON = JSON.stringify(context.paperclipWorkspaces);
  }

  const userEnv = asObject(config.env);
  for (const [k, v] of Object.entries(userEnv)) {
    if (typeof v !== "string") continue;
    if (k === "PAPERCLIP_API_KEY" || k === "PAPERCLIP_WAKE_PAYLOAD_JSON") continue;
    if (k.startsWith("PAPERCLIP_") && k in env) continue;
    env[k] = v;
  }

  if (ctx.runId) env.PAPERCLIP_RUN_ID = ctx.runId;
  delete env.PAPERCLIP_API_KEY;
  delete env.PAPERCLIP_WAKE_PAYLOAD_JSON;
  if (ctx.authToken) env.PAPERCLIP_API_KEY = ctx.authToken;

  const envTaskId =
    asNonEmptyString(context.taskId) || asNonEmptyString(context.issueId) || asNonEmptyString(config.taskId);
  if (envTaskId) env.PAPERCLIP_TASK_ID = envTaskId;
  const envWakeReason = asNonEmptyString(context.wakeReason) || asNonEmptyString(config.wakeReason);
  if (envWakeReason) env.PAPERCLIP_WAKE_REASON = envWakeReason;
  const envCommentId =
    asNonEmptyString(context.commentId) ||
    asNonEmptyString(context.wakeCommentId) ||
    asNonEmptyString(config.commentId);
  if (envCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = envCommentId;

  env.PATH = mergedPath;
  env.TERM = "xterm-256color";
  env.NO_BROWSER = "1";

  return { env, inheritedEnv, workspaceCwd, searchPath: mergedPath };
}
