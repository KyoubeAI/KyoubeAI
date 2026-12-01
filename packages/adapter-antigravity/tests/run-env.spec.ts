// The whole environment a run hands agy, for representative inputs. Each case replaces the server's
// environment for the run, so an expected object below is everything agy receives: which variables
// are passed, which value wins where two sources name the same one, and how PATH is assembled.
// Temporary paths read as <tmp>.
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildRunEnv } from "../src/env.js";
import { execute, refreshModels, testEnvironment } from "../src/index.js";

type RunInput = Omit<Parameters<typeof execute>[0], "onLog" | "runtime"> & { runtime?: Parameters<typeof execute>[0]["runtime"] };

interface EnvCase {
  name: string;
  server: (tmp: string) => Record<string, string>;
  run: (tmp: string, agy: string) => RunInput;
  /** The server variables the run inherits, before its own are added. */
  inherited: string[];
  expected: Record<string, string>;
}

const MODEL = "gemini-4-argon-high";
const NO_SESSION = { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null };
const DEFAULT_PATH = "/usr/local/bin:/opt/homebrew/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin";

const ENV_CASES: EnvCase[] = [
  {
    name: "a run given only a model and a folder, on a server whose PATH is empty",
    server: () => ({ HOME: "/home/srv", PATH: "", LANG: "C.UTF-8" }),
    run: (tmp, agy) => ({
      runId: "run-1",
      agent: { id: "a1", companyId: "c1", name: "A", adapterType: "antigravity_local", adapterConfig: {} },
      config: { command: agy, model: MODEL, cwd: `${tmp}/ws` },
      context: {},
    }),
    inherited: ["HOME", "PATH", "LANG"],
    expected: {
      HOME: "/home/srv",
      LANG: "C.UTF-8",
      PATH: "/home/srv/.local/bin:/home/srv/.local/bin",
      PAPERCLIP_AGENT_ID: "a1",
      PAPERCLIP_COMPANY_ID: "c1",
      PAPERCLIP_API_URL: "http://localhost:3100",
      PAPERCLIP_WORKSPACE_CWD: "<tmp>/ws",
      PAPERCLIP_RUN_ID: "run-1",
      TERM: "xterm-256color",
      NO_BROWSER: "1",
    },
  },
  {
    name: "the full set: the server's own variables filtered, runtime tools, the core's workspace and the agent's env",
    server: () => ({
      HOME: "/home/srv",
      PATH: "/srv/bin:/usr/bin",
      LANG: "C.UTF-8",
      PAPERCLIP_HOME: "/paperclip-home",
      PAPERCLIP_LISTEN_HOST: "0.0.0.0",
      PAPERCLIP_LISTEN_PORT: "3999",
      PAPERCLIP_RUNTIME_API_URL: "http://runtime.internal:3100",
      PAPERCLIP_API_KEY: "server-key",
      PAPERCLIP_AGENT_ID: "server-agent",
      PAPERCLIP_SOMETHING: "dropped",
      DATABASE_URL: "postgres://u:p@db/x",
      KYOUBE_DATABASE_URL: "postgres://u:p@db/y",
      KYOUBE_BOARD_API_KEY: "board",
      BETTER_AUTH_SECRET: "auth",
      POSTGRES_PASSWORD: "pg",
      GEMINI_API_KEY: "gem",
      KEEP_ME: "kept",
    }),
    run: (tmp, agy) => ({
      runId: "run-2",
      agent: { id: "a2", companyId: "c2", name: "B", adapterType: "antigravity_local", adapterConfig: {} },
      authToken: "run-jwt",
      runtimeTools: {
        mcpEndpoint: "http://mcp.internal/x",
        bearerToken: "rt-token",
        expiresAt: "2026-12-01T00:00:00Z",
        rest: { connectionsSearch: "http://search.internal", connectionRequest: "http://request.internal" },
        tools: ["search", "request"],
        guidance: "use the tools",
      },
      config: {
        command: agy,
        model: MODEL,
        cwd: `${tmp}/configured`,
        env: {
          HOME: `${tmp}/agent-home`,
          PAPERCLIP_API_KEY: "user-key",
          PAPERCLIP_WAKE_PAYLOAD_JSON: "{}",
          PAPERCLIP_AGENT_ID: "user-agent",
          PAPERCLIP_CUSTOM: "custom",
          PAPERCLIP_TASK_ID: "user-task",
          PATH: "/user/path",
          TERM: "dumb",
          NO_BROWSER: "0",
          USER_VAR: "u",
          KEEP_ME: "user-kept",
          NOT_A_STRING: 5,
        },
      },
      context: {
        taskId: "T-1",
        wakeReason: "issue_assigned",
        commentId: "cm-1",
        agentHome: `${tmp}/agent-home`,
        paperclipWorkspace: {
          cwd: `${tmp}/core-ws`,
          source: "project_primary",
          strategy: "git_worktree",
          workspaceId: "ws-1",
          repoUrl: "https://bot:tok@github.com/o/r.git",
          repoRef: "main",
          branchName: "agent/x",
          worktreePath: `${tmp}/wt`,
        },
        paperclipWorkspaces: [{ cwd: `${tmp}/core-ws` }],
      },
    }),
    inherited: ["HOME", "PATH", "LANG", "PAPERCLIP_LISTEN_HOST", "PAPERCLIP_LISTEN_PORT", "PAPERCLIP_RUNTIME_API_URL", "GEMINI_API_KEY", "KEEP_ME"],
    expected: {
      HOME: "<tmp>/agent-home",
      PATH: "<tmp>/agent-home/.local/bin:/home/srv/.local/bin:/srv/bin:/usr/bin",
      LANG: "C.UTF-8",
      PAPERCLIP_LISTEN_HOST: "0.0.0.0",
      PAPERCLIP_LISTEN_PORT: "3999",
      PAPERCLIP_RUNTIME_API_URL: "http://runtime.internal:3100",
      GEMINI_API_KEY: "gem",
      KEEP_ME: "user-kept",
      PAPERCLIP_AGENT_ID: "a2",
      PAPERCLIP_COMPANY_ID: "c2",
      PAPERCLIP_API_URL: "http://runtime.internal:3100",
      PAPERCLIP_RUNTIME_TOOLS_MCP_URL: "http://mcp.internal/x",
      PAPERCLIP_RUNTIME_TOOLS_TOKEN: "rt-token",
      PAPERCLIP_RUNTIME_TOOLS_EXPIRES_AT: "2026-12-01T00:00:00Z",
      PAPERCLIP_RUNTIME_TOOLS_CONNECTIONS_SEARCH_URL: "http://search.internal",
      PAPERCLIP_RUNTIME_TOOLS_CONNECTION_REQUEST_URL: "http://request.internal",
      PAPERCLIP_RUNTIME_TOOLS_AVAILABLE: "search,request",
      PAPERCLIP_RUNTIME_TOOLS_GUIDANCE: "use the tools",
      PAPERCLIP_WORKSPACE_CWD: "<tmp>/core-ws",
      PAPERCLIP_WORKSPACE_SOURCE: "project_primary",
      PAPERCLIP_WORKSPACE_STRATEGY: "git_worktree",
      PAPERCLIP_WORKSPACE_ID: "ws-1",
      PAPERCLIP_WORKSPACE_REPO_URL: "https://bot:tok@github.com/o/r.git",
      PAPERCLIP_WORKSPACE_REPO_REF: "main",
      PAPERCLIP_WORKSPACE_BRANCH: "agent/x",
      PAPERCLIP_WORKSPACE_WORKTREE_PATH: "<tmp>/wt",
      AGENT_HOME: "<tmp>/agent-home",
      PAPERCLIP_WORKSPACES_JSON: '[{"cwd":"<tmp>/core-ws"}]',
      PAPERCLIP_CUSTOM: "custom",
      USER_VAR: "u",
      PAPERCLIP_RUN_ID: "run-2",
      PAPERCLIP_API_KEY: "run-jwt",
      PAPERCLIP_TASK_ID: "T-1",
      PAPERCLIP_WAKE_REASON: "issue_assigned",
      PAPERCLIP_WAKE_COMMENT_ID: "cm-1",
      TERM: "xterm-256color",
      NO_BROWSER: "1",
    },
  },
  {
    name: "an agent home giving way to the configured folder, fallbacks from the config, the server's API URL and no PATH",
    server: (tmp) => ({
      HOME: "/home/srv",
      HOST: "::1",
      PAPERCLIP_HOME: `${tmp}/pc-home`,
      PAPERCLIP_API_URL: "http://api.example:8080/api",
    }),
    run: (tmp, agy) => ({
      runId: "",
      agent: { id: "a3", companyId: "c3", name: "C", adapterType: "antigravity_local", adapterConfig: {} },
      config: { command: agy, model: MODEL, cwd: `${tmp}/configured`, taskId: "cfg-task", wakeReason: "cfg-wake", commentId: "cfg-comment" },
      context: {
        wakeCommentId: "wc-1",
        workspaceStrategy: "ctx-strategy",
        workspaceId: "ctx-ws-id",
        workspaceBranch: "ctx-branch",
        paperclipWorkspace: { cwd: `${tmp}/home-ws`, source: "agent_home" },
        paperclipWorkspaces: [],
      },
    }),
    inherited: ["HOME", "HOST"],
    expected: {
      HOME: "/home/srv",
      HOST: "::1",
      PATH: `<tmp>/pc-home/.local/bin:/home/srv/.local/bin:${DEFAULT_PATH}`,
      PAPERCLIP_AGENT_ID: "a3",
      PAPERCLIP_COMPANY_ID: "c3",
      PAPERCLIP_API_URL: "http://api.example:8080/api",
      PAPERCLIP_WORKSPACE_CWD: "<tmp>/configured",
      PAPERCLIP_WORKSPACE_SOURCE: "agent_home",
      PAPERCLIP_WORKSPACE_STRATEGY: "ctx-strategy",
      PAPERCLIP_WORKSPACE_ID: "ctx-ws-id",
      PAPERCLIP_WORKSPACE_BRANCH: "ctx-branch",
      PAPERCLIP_TASK_ID: "cfg-task",
      PAPERCLIP_WAKE_REASON: "cfg-wake",
      PAPERCLIP_WAKE_COMMENT_ID: "wc-1",
      TERM: "xterm-256color",
      NO_BROWSER: "1",
    },
  },
  {
    name: "the context's own workspace folder over workspaceDir, an IPv6 HOST and PORT, and an issue id as the task",
    server: () => ({ HOME: "/home/srv", PATH: "/usr/bin", HOST: "fe80::1", PORT: "4100" }),
    run: (tmp, agy) => ({
      runId: "run-4",
      agent: { id: "a4", companyId: "c4", name: "D", adapterType: "antigravity_local", adapterConfig: {} },
      config: { command: agy, model: MODEL, workspaceDir: `${tmp}/wsdir` },
      context: { workspaceCwd: `${tmp}/ctx-ws`, issueId: "ISS-7", paperclipWorkspaces: [{ cwd: "x" }] },
    }),
    inherited: ["HOME", "PATH", "HOST", "PORT"],
    expected: {
      HOME: "/home/srv",
      PATH: "/home/srv/.local/bin:/home/srv/.local/bin:/usr/bin",
      HOST: "fe80::1",
      PORT: "4100",
      PAPERCLIP_AGENT_ID: "a4",
      PAPERCLIP_COMPANY_ID: "c4",
      PAPERCLIP_API_URL: "http://[fe80::1]:4100",
      PAPERCLIP_WORKSPACE_CWD: "<tmp>/ctx-ws",
      PAPERCLIP_WORKSPACES_JSON: '[{"cwd":"x"}]',
      PAPERCLIP_RUN_ID: "run-4",
      PAPERCLIP_TASK_ID: "ISS-7",
      TERM: "xterm-256color",
      NO_BROWSER: "1",
    },
  },
];

/** Runs `fn` with the server's whole environment replaced by `env`, and puts the original back. */
async function withServerEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

/** A stand-in for agy that writes the environment it was given next to itself and reports success. */
async function writeFakeAgy(tmp: string): Promise<string> {
  const agy = path.join(tmp, "fake-agy");
  await writeFile(
    agy,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "process.stdin.resume();",
      "process.stdin.on('end', () => {",
      "  fs.writeFileSync(path.join(__dirname, 'env.json'), JSON.stringify(process.env));",
      "  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }) + '\\n');",
      "});",
    ].join("\n"),
  );
  await chmod(agy, 0o755);
  return agy;
}

const withPlaceholders = (env: Record<string, string>, tmp: string) =>
  Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.split(tmp).join("<tmp>")]));

describe("the environment a run hands agy", () => {
  it.each(ENV_CASES.map((c) => [c.name, c] as const))("%s", async (_name, envCase) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-runenv-"));
    const agy = await writeFakeAgy(tmp);
    const result = await withServerEnv(envCase.server(tmp), () =>
      execute({ runtime: NO_SESSION, ...envCase.run(tmp, agy), onLog: async () => {} }),
    );
    expect(result.exitCode).toBe(0);
    const received = JSON.parse(await readFile(path.join(tmp, "env.json"), "utf8")) as Record<string, string>;
    expect(withPlaceholders(received, tmp)).toEqual(envCase.expected);
  });

  it.each(ENV_CASES.map((c) => [c.name, c] as const))("is what buildRunEnv builds: %s", async (_name, envCase) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-runenv-"));
    const server = envCase.server(tmp);
    const ctx = { runtime: NO_SESSION, ...envCase.run(tmp, path.join(tmp, "fake-agy")), onLog: async () => {} };
    const built = await withServerEnv(server, async () => buildRunEnv(ctx, ctx.config));
    expect(withPlaceholders(built.env, tmp)).toEqual(envCase.expected);
    expect(built.inheritedEnv).toEqual(Object.fromEntries(envCase.inherited.map((k) => [k, server[k]])));
    expect(built.searchPath.split(tmp).join("<tmp>")).toBe(envCase.expected.PATH);
    expect(built.workspaceCwd.split(tmp).join("<tmp>")).toBe(envCase.expected.PAPERCLIP_WORKSPACE_CWD);
  });
});

/** A stand-in for agy that answers a run, `--version` and `models`, writing the PATH each was given next to itself. */
async function writePathRecordingAgy(tmp: string): Promise<string> {
  const agy = path.join(tmp, "fake-agy-path");
  await writeFile(
    agy,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const kind = process.argv.includes('models') ? 'models' : process.argv.includes('--version') ? 'version' : 'run';",
      "fs.writeFileSync(path.join(__dirname, `path-${kind}.txt`), process.env.PATH ?? '<unset>');",
      "if (kind === 'models') process.stdout.write('gemini-4-argon-high\\tGemini 4 Argon (High)\\n');",
      "else if (kind === 'version') process.stdout.write('1.4.12\\n');",
      "else { process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }) + '\\n')); }",
    ].join("\n"),
  );
  await chmod(agy, 0o755);
  return agy;
}

describe("the PATH every process the adapter starts searches", () => {
  it.each([
    ["the server's PATH", "/srv/bin:/usr/bin", "<tmp>/pc-home/.local/bin:/home/srv/.local/bin:/srv/bin:/usr/bin"],
    ["an empty server PATH, which leaves no empty entry (an empty entry would search the current folder)", "", "<tmp>/pc-home/.local/bin:/home/srv/.local/bin"],
    ["no server PATH, which falls back to the same default everywhere", undefined, `<tmp>/pc-home/.local/bin:/home/srv/.local/bin:${DEFAULT_PATH}`],
  ])("is the same for a run, the environment test and the model list, with %s", async (_label, serverPath, expected) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-path-"));
    const agy = await writePathRecordingAgy(tmp);
    const server: Record<string, string> = { HOME: "/home/srv", PAPERCLIP_HOME: `${tmp}/pc-home` };
    if (serverPath !== undefined) server.PATH = serverPath;
    await withServerEnv(server, async () => {
      await execute({
        runId: "run-path",
        agent: { id: "a1", companyId: "c1", name: "A", adapterType: "antigravity_local", adapterConfig: {} },
        runtime: NO_SESSION,
        config: { command: agy, model: MODEL, cwd: `${tmp}/ws` },
        context: {},
        onLog: async () => {},
      });
      await testEnvironment({ companyId: "c1", adapterType: "antigravity_local", config: { command: agy, model: MODEL, cwd: `${tmp}/ws` } });
      await refreshModels({ config: { command: agy } });
    });
    const searched = async (kind: string) => (await readFile(path.join(tmp, `path-${kind}.txt`), "utf8")).split(tmp).join("<tmp>");
    expect(await searched("run")).toBe(expected);
    expect(await searched("version")).toBe(expected);
    expect(await searched("models")).toBe(expected);
  });
});
