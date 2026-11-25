import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ADAPTER_LABEL,
  ADAPTER_TYPE,
  ANTIGRAVITY_MODELS,
  buildPrompt,
  createServerAdapter,
  detectAntigravityAuthRequired,
  detectModel,
  execute,
  getConfigSchema,
  inferProviderFromModel,
  isAntigravitySessionUnrecoverableError,
  listSkills,
  parseAntigravityJsonl,
  parseModelsOutput,
  reconcileAntigravitySkills,
  refreshModels,
  runChildProcess,
  resolveModelId,
  sessionCodec,
  syncSkills,
  testEnvironment,
} from "../src/index.js";
import { redactUrlPasswords } from "../src/execute.js";
import { createStdoutParser, parseStdoutLine } from "../src/ui-parser.js";

describe("createServerAdapter", () => {
  it("creates a valid ServerAdapterModule for antigravity_local", () => {
    const adapter = createServerAdapter();
    expect(adapter.type).toBe("antigravity_local");
    expect(adapter.label).toBe("Antigravity");
    expect(ADAPTER_TYPE).toBe("antigravity_local");
    expect(ADAPTER_LABEL).toBe("Antigravity");
    expect(adapter.models).toEqual(ANTIGRAVITY_MODELS);
    expect(adapter.supportsLocalAgentJwt).toBe(true);
    expect(adapter.supportsInstructionsBundle).toBe(true);
    expect(adapter.instructionsPathKey).toBe("instructionsFilePath");
    expect(adapter.getRuntimeCommandSpec?.({})).toEqual({
      command: "agy",
      detectCommand: "agy",
      installCommand: null,
    });
  });

  it("serializes and deserializes session parameters via sessionCodec", () => {
    const raw = { sessionId: "9ef5543e-46fa-49b0-b4da-a23d2d29116c", cwd: "/workspace" };
    const deserialized = sessionCodec.deserialize(raw);
    expect(deserialized).toEqual({
      sessionId: "9ef5543e-46fa-49b0-b4da-a23d2d29116c",
      conversationId: "9ef5543e-46fa-49b0-b4da-a23d2d29116c",
      cwd: "/workspace",
    });
    expect(sessionCodec.serialize(deserialized)).toEqual(deserialized);
    expect(sessionCodec.getDisplayId?.(deserialized)).toBe("9ef5543e-46fa-49");
    expect(sessionCodec.deserialize(null)).toBeNull();
    expect(sessionCodec.deserialize({})).toBeNull();
  });

  it("exposes declarative config schema fields", () => {
    const schema = getConfigSchema();
    expect(schema.fields.map((f) => f.key)).toEqual([
      "effort",
      "dangerouslySkipPermissions",
      "disableSlashCommands",
      "mode",
      "persistSession",
      "timeoutSec",
      "graceSec",
    ]);
  });
});

describe("models & detectModel", () => {
  it("parses agy models tabular output", () => {
    const sample = [
      "Available models:",
      "",
      "  Model ID                      Display Name",
      "  ------------------------------------------------------------",
      "  gemini-4-argon-high           Gemini 4 Argon (High)",
      "  claude-sonnet-5-5-high        Claude Sonnet 5.5 (High)",
      "  gpt-oss-120b-medium           GPT-OSS 120B (Medium)",
    ].join("\n");
    expect(parseModelsOutput(sample)).toEqual([
      { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" },
      { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
      { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" },
    ]);
  });

  it("parses the tab-separated lines agy 1.4 prints", () => {
    const sample = [
      "Fetching available models...",
      "gemini-4-argon-medium\tGemini 4 Argon (Medium)",
      "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
    ].join("\n");
    expect(parseModelsOutput(sample)).toEqual([
      { id: "gemini-4-argon-medium", label: "Gemini 4 Argon (Medium)" },
      { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" },
    ]);
  });

  it("resolves model IDs from either ID or human display label", () => {
    expect(resolveModelId("Gemini 4 Argon (High)")).toBe("gemini-4-argon-high");
    expect(resolveModelId("claude-opus-5-5-medium")).toBe("claude-opus-5-5-medium");
    expect(resolveModelId("")).toBe("gemini-4-argon-high");
    expect(inferProviderFromModel("gemini-4-argon-high")).toBe("google");
    expect(inferProviderFromModel("claude-sonnet-5-5-high")).toBe("anthropic");
    expect(inferProviderFromModel("gpt-oss-120b-medium")).toBe("openai");
  });

  it("detects model from settings.json", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agy-settings-"));
    const settingsPath = path.join(dir, "settings.json");
    await writeFile(settingsPath, JSON.stringify({ model: "Claude Opus 5.5 (High)" }));
    const detected = await detectModel(settingsPath);
    expect(detected).toEqual({
      model: "claude-opus-5-5-high",
      provider: "anthropic",
      source: settingsPath,
    });
  });
});

describe("parseAntigravityJsonl & ui-parser", () => {
  const sampleStream = [
    "[antigravity] Starting Antigravity CLI (model=gemini-4-argon-high, timeout=900s)",
    JSON.stringify({
      event: "init",
      conversation_id: "9ef5543e-46fa-49b0-b4da-a23d2d29116c",
      init: {
        cwd: "/workspace",
        tools: ["run_command", "read_file"],
        permission_mode: "always-proceed",
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "9ef5543e-46fa-49b0-b4da-a23d2d29116c",
        step_index: 0,
        state: "DONE",
        step_type: "user_input",
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "9ef5543e-46fa-49b0-b4da-a23d2d29116c",
        step_index: 1,
        state: "ACTIVE",
        step_type: "agent_response",
        thinking_delta: "Checking workspace...",
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "9ef5543e-46fa-49b0-b4da-a23d2d29116c",
        step_index: 2,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: {
          name: "run_command",
          parameters: { CommandLine: "echo hi" },
        },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "9ef5543e-46fa-49b0-b4da-a23d2d29116c",
        step_index: 2,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: {
          name: "run_command",
          parameters: { CommandLine: "echo hi" },
          output: "hi\n",
        },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "9ef5543e-46fa-49b0-b4da-a23d2d29116c",
        step_index: 3,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "AGY_STREAM_OK",
        usage: {
          input_tokens: 5120,
          output_tokens: 4,
          thinking_tokens: 43,
          cache_read_tokens: 100,
          total_tokens: 5267,
        },
      },
    }),
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "9ef5543e-46fa-49b0-b4da-a23d2d29116c",
        status: "SUCCESS",
        response: "AGY_STREAM_OK",
        duration_seconds: 2.33,
        num_turns: 1,
        usage: {
          input_tokens: 5120,
          output_tokens: 4,
          thinking_tokens: 43,
          cache_read_tokens: 100,
          total_tokens: 5267,
        },
      },
    }),
  ].join("\n");

  it("extracts sessionId, summary, and usage from stream-json output", () => {
    const parsed = parseAntigravityJsonl(sampleStream);
    expect(parsed.sessionId).toBe("9ef5543e-46fa-49b0-b4da-a23d2d29116c");
    expect(parsed.summary).toBe("AGY_STREAM_OK");
    expect(parsed.status).toBe("SUCCESS");
    expect(parsed.usage).toEqual({
      inputTokens: 5120,
      outputTokens: 47,
      cachedInputTokens: 100,
    });
  });

  it("parses stream-json lines into UI TranscriptEntry items", () => {
    const parser = createStdoutParser();
    const entries = sampleStream
      .split("\n")
      .flatMap((line) => parser.parseLine(line, "2026-10-31T00:00:00Z"));
    expect(entries.map((e) => e.kind)).toEqual([
      "system",
      "init",
      "thinking",
      "tool_call",
      "tool_result",
      "assistant",
      "result",
    ]);
    expect(entries[1]).toEqual({
      kind: "init",
      ts: "2026-10-31T00:00:00Z",
      model: "antigravity",
      sessionId: "9ef5543e-46fa-49b0-b4da-a23d2d29116c",
    });
    expect(entries[3]).toEqual({
      kind: "tool_call",
      ts: "2026-10-31T00:00:00Z",
      name: "run_command",
      toolUseId: "agy-tool-9ef5543e-46fa-49b0-b4da-a23d2d29116c-2",
      input: { CommandLine: "echo hi" },
    });
    expect(entries[4]).toEqual({
      kind: "tool_result",
      ts: "2026-10-31T00:00:00Z",
      toolUseId: "agy-tool-9ef5543e-46fa-49b0-b4da-a23d2d29116c-2",
      content: "hi\n",
      isError: false,
    });
    const retry = parser.parseLine(
      JSON.stringify({
        event: "step_update",
        step_update: { conversation_id: "fresh-conv", step_index: 2, state: "ACTIVE", step_type: "tool", tool_info: { name: "view_file", parameters: {} } },
      }),
      "2026-10-31T00:00:01Z",
    );
    expect(retry).toEqual([
      { kind: "tool_call", ts: "2026-10-31T00:00:01Z", name: "view_file", toolUseId: "agy-tool-fresh-conv-2", input: {} },
    ]);
    expect(parseStdoutLine("plain text line", "2026-10-31T00:00:00Z")).toEqual([
      { kind: "stdout", ts: "2026-10-31T00:00:00Z", text: "plain text line" },
    ]);
  });

  it("identifies unrecoverable session and auth errors", () => {
    expect(isAntigravitySessionUnrecoverableError("", "Error: conversation 123 not found")).toBe(true);
    expect(isAntigravitySessionUnrecoverableError("all good", "")).toBe(false);
    expect(detectAntigravityAuthRequired("", "Not logged in. Please run `agy login`")).toBe(true);
  });
});

describe("skills reconciliation", () => {
  it("links desired KyoubeAI skills into ~/.gemini/config/skills and lists them", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-skills-"));
    const skillSource = path.join(tmp, "source-skills", "kyoube-data");
    await mkdir(skillSource, { recursive: true });
    await writeFile(path.join(skillSource, "SKILL.md"), "---\nname: kyoube-data\n---\n");

    const config = {
      env: { HOME: tmp },
      paperclipRuntimeSkills: [
        {
          key: "plugin/kyoube-apps/kyoube-data",
          runtimeName: "kyoube-data",
          source: skillSource,
        },
      ],
      paperclipSkillSync: {
        desiredSkills: ["plugin/kyoube-apps/kyoube-data"],
      },
    };

    const before = await listSkills({ adapterType: "antigravity_local", config });
    expect(before.entries[0]?.state).toBe("configured");

    const after = await syncSkills(
      { adapterType: "antigravity_local", config },
      ["plugin/kyoube-apps/kyoube-data"],
    );
    expect(after.entries[0]?.state).toBe("installed");
    const targetLink = path.join(tmp, ".gemini", "config", "skills", "kyoube-data");
    expect(await readlink(targetLink)).toBe(skillSource);
  });
});

describe("redactUrlPasswords", () => {
  const masked = (input: string, secret: string, kept: string[]) => {
    const out = redactUrlPasswords(input);
    expect(out).not.toContain(secret);
    for (const k of kept) expect(out).toContain(k);
  };

  it("masks a password with a raw @, an empty user, a slash, or percent-encoding", () => {
    masked("postgres://u:p@ss@h/db", "p@ss", ["postgres://u:", "@h/db"]);
    expect(redactUrlPasswords("postgres://u:p@ss@h/db")).not.toContain("ss@");
    masked("redis://:secret@h:6379", "secret", ["redis://:", "@h:6379"]);
    masked("postgres://u:pa/ss@h/db", "pa/ss", ["postgres://u:", "@h/db"]);
    masked("postgres://u:p%40ss%2Fx@h/db", "p%40ss", ["postgres://u:", "@h/db"]);
  });

  it("masks two URLs in one string and a URL inside a JSON string", () => {
    const two = redactUrlPasswords("a https://u:one@h1/x and https://v:two@h2/y");
    expect(two).not.toMatch(/one|two/);
    expect(two).toContain("https://u:");
    expect(two).toContain("https://v:");
    expect(two).toContain("@h1/x");
    expect(two).toContain("@h2/y");
    const json = redactUrlPasswords(JSON.stringify({ repoUrl: "https://bot:tok-9@github.com/o/r.git" }));
    expect(json).not.toContain("tok-9");
    expect(JSON.parse(json).repoUrl).toBe("https://bot:***REDACTED***@github.com/o/r.git");
  });

  it("leaves text without a password alone", () => {
    for (const text of [
      "https://example.com/path",
      "http://host:8080/x",
      "user@example.com",
      "git@github.com:org/repo.git",
      "scheme://user@host/",
      "https://example.com/a@b",
    ]) {
      expect(redactUrlPasswords(text)).toBe(text);
    }
  });

  it("masks a URL whose scheme follows a digit, a dot, a plus or a minus", () => {
    masked("1.https://u:pw1@h/x", "pw1", ["1.https://u:", "@h/x"]);
    masked("v2-https://u:pw2@h", "pw2", ["v2-https://u:", "@h"]);
    masked("git+https://bot:pw3@github.com/o/r.git", "pw3", ["git+https://bot:", "@github.com"]);
  });

  it("masks a password up to 2,048 characters long, and leaves a longer run up to an @ as it is", () => {
    const long = "p".repeat(2048);
    expect(redactUrlPasswords(`https://u:${long}@h/x`)).toBe("https://u:***REDACTED***@h/x");
    const longer = "p".repeat(2049);
    expect(redactUrlPasswords(`https://u:${longer}@h/x`)).toBe(`https://u:${longer}@h/x`);
  });

  // Prompts and task context reach this in the server process; anyone who can write a task can send any text.
  it("finishes fast on long text built to make a URL pattern backtrack", () => {
    for (const text of [
      "a".repeat(1_000_000),
      `a://${"a".repeat(1_000_000)}`,
      `://${"a".repeat(1_000_000)}`,
      "a://x:".repeat(50_000),
      `${"a://x:".repeat(50_000)}@`,
      "a1".repeat(500_000),
      `@${"a://x:".repeat(50_000)}`,
    ]) {
      const started = performance.now();
      redactUrlPasswords(text);
      expect(performance.now() - started, text.slice(0, 12)).toBeLessThan(250);
    }
  });

  it("masks what the earlier single pattern masked, on short mixed text", () => {
    // The pattern before the time bounds, for passwords under the length limit.
    const earlier = (text: string) => text.replace(/([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*):[^\s?#"']*@/gi, "$1:***REDACTED***@");
    const alphabet = ["a", "b", "h", "1", ".", "+", "-", ":", "/", "@", " ", "?", "#", '"', "'", "_", "://"];
    let seed = 7;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
    for (let i = 0; i < 20_000; i++) {
      let text = "";
      for (let n = next() % 30; n > 0; n--) text += alphabet[next() % alphabet.length];
      expect(redactUrlPasswords(text), JSON.stringify(text)).toBe(earlier(text));
    }
  });
});

describe("the CLI's other child processes", () => {
  it("never hand the server's database and auth secrets to agy for a model list or an environment test", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-envsites-"));
    const fakeBin = path.join(tmp, "fake-agy.sh");
    await writeFile(
      fakeBin,
      [
        "#!/usr/bin/env bash",
        "if [[ \"$1\" == models ]]; then f=models; else f=version; fi",
        "env > \"$(dirname \"$0\")/env-$f.txt\"",
        "if [[ \"$1\" == models ]]; then echo 'gemini-4-argon-high\tGemini 4 Argon (High)'; else echo '1.4.12'; fi",
      ].join("\n"),
    );
    await chmod(fakeBin, 0o755);
    const denied = {
      DATABASE_URL: "postgres://x:y@db/z",
      KYOUBE_DATABASE_URL: "postgres://x:y@db/z",
      BETTER_AUTH_SECRET: "s",
      KYOUBE_BOARD_API_KEY: "k",
      POSTGRES_PASSWORD: "p",
    };
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries({ ...denied, KEEP_FOR_SITES: "kept" })) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      await refreshModels({ config: { command: fakeBin } });
      await testEnvironment({
        companyId: "c1",
        adapterType: "antigravity_local",
        config: { command: fakeBin, cwd: tmp, env: { HOME: tmp } },
      });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    for (const file of ["env-models.txt", "env-version.txt"]) {
      const keys = (await readFile(path.join(tmp, file), "utf8")).split("\n").map((l) => l.split("=")[0]);
      for (const key of Object.keys(denied)) expect(keys, `${file} has ${key}`).not.toContain(key);
      expect(keys).toContain("KEEP_FOR_SITES");
    }
  });
});

describe("skills at run start", () => {
  async function setup() {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-skills2-"));
    const mk = async (name: string) => {
      const dir = path.join(tmp, "source-skills", name);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
      return dir;
    };
    const skillsHome = path.join(tmp, ".gemini", "config", "skills");
    await mkdir(skillsHome, { recursive: true });
    return { tmp, mk, skillsHome };
  }

  it("adds links at run start and removes none", async () => {
    const { tmp, mk, skillsHome } = await setup();
    const a = await mk("skill-a");
    const b = await mk("skill-b");
    const config = {
      env: { HOME: tmp },
      paperclipRuntimeSkills: [
        { key: "k/a", runtimeName: "skill-a", source: a },
        { key: "k/b", runtimeName: "skill-b", source: b },
      ],
      paperclipSkillSync: { desiredSkills: ["k/a", "k/b"] },
    };
    await reconcileAntigravitySkills(config);
    // The person unassigns skill-b; the next run only adds.
    const narrowed = { ...config, paperclipSkillSync: { desiredSkills: ["k/a"] } };
    await reconcileAntigravitySkills(narrowed);
    expect(await readlink(path.join(skillsHome, "skill-b"))).toBe(b);
    // An explicit skill sync is where an unassigned skill is unlinked.
    await syncSkills({ adapterType: "antigravity_local", config: narrowed }, ["k/a"]);
    await expect(lstat(path.join(skillsHome, "skill-b"))).rejects.toThrow();
    expect(await readlink(path.join(skillsHome, "skill-a"))).toBe(a);
  });

  it("leaves a foreign symlink of the same name alone and reports it", async () => {
    const { tmp, mk, skillsHome } = await setup();
    const a = await mk("skill-a");
    const b = await mk("skill-b");
    const foreignTarget = await mkdtemp(path.join(os.tmpdir(), "agy-foreign-"));
    await symlink(foreignTarget, path.join(skillsHome, "skill-a"), "dir");
    const reported: string[] = [];
    const config = {
      env: { HOME: tmp },
      paperclipRuntimeSkills: [
        { key: "k/a", runtimeName: "skill-a", source: a },
        { key: "k/b", runtimeName: "skill-b", source: b },
      ],
    };
    await reconcileAntigravitySkills(config, undefined, { onForeign: (name) => reported.push(name) });
    expect(await readlink(path.join(skillsHome, "skill-a"))).toBe(foreignTarget);
    expect(reported).toEqual(["skill-a"]);
    // One occupied name does not stop the others.
    expect(await readlink(path.join(skillsHome, "skill-b"))).toBe(b);
  });

  it("rejects a runtime name with a path separator or .. before touching the disk", async () => {
    const { tmp, mk } = await setup();
    const a = await mk("skill-a");
    for (const runtimeName of ["../escape", "a/b", "a\\b", "..", "x..y"]) {
      const config = {
        env: { HOME: tmp },
        paperclipRuntimeSkills: [{ key: "k/a", runtimeName, source: a }],
      };
      await expect(reconcileAntigravitySkills(config)).rejects.toThrow(/runtime name/);
    }
    await expect(lstat(path.join(tmp, ".gemini", "config", "escape"))).rejects.toThrow();
    await expect(lstat(path.join(tmp, "escape"))).rejects.toThrow();
  });
});

describe("execute & testEnvironment", () => {
  it("spawns the configured agy binary, retries on stale conversation, and returns structured result", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-exec-"));
    const fakeBin = path.join(tmp, "fake-agy.sh");
    await writeFile(
      fakeBin,
      [
        "#!/usr/bin/env bash",
        "if [[ \"$*\" == *\"--version\"* ]]; then",
        "  echo '1.4.12'",
        "  exit 0",
        "fi",
        "printf '%s\\n' \"$@\" > \"$(dirname \"$0\")/args-$$.txt\"",
        "if [[ \"$*\" == *\"--conversation stale-id\"* ]]; then",
        "  echo 'Error: conversation stale-id not found' >&2",
        "  exit 1",
        "fi",
        "cat > \"$(dirname \"$0\")/stdin.txt\"",
        "echo '{\"event\":\"init\",\"conversation_id\":\"fresh-conv-123\",\"init\":{\"cwd\":\"'\"$PWD\"'\"}}'",
        "echo '{\"event\":\"result\",\"result\":{\"conversation_id\":\"fresh-conv-123\",\"status\":\"SUCCESS\",\"response\":\"Done task '\"$PAPERCLIP_TASK_ID\"'\",\"usage\":{\"input_tokens\":120,\"output_tokens\":30,\"thinking_tokens\":10,\"cache_read_tokens\":5}}}'",
      ].join("\n"),
    );
    await chmod(fakeBin, 0o755);

    const oauthDir = path.join(tmp, ".gemini", "antigravity-cli");
    await mkdir(oauthDir, { recursive: true });
    await writeFile(path.join(oauthDir, "antigravity-oauth-token"), "token-data");

    const envTest = await testEnvironment({
      companyId: "c1",
      adapterType: "antigravity_local",
      config: { command: fakeBin, cwd: tmp, env: { HOME: tmp } },
    });
    expect(envTest.status).toBe("pass");
    expect(envTest.checks.some((c) => c.code === "antigravity_cli_installed")).toBe(true);
    expect(envTest.checks.some((c) => c.code === "antigravity_auth_oauth")).toBe(true);

    const logs: string[] = [];
    let spawnedPid = 0;
    const res = await execute({
      runId: "run-99",
      agent: {
        id: "agent-1",
        companyId: "comp-1",
        name: "Builder",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: "stale-id",
        sessionParams: { sessionId: "stale-id" },
        sessionDisplayId: "stale-id",
        taskKey: null,
      },
      config: {
        command: fakeBin,
        cwd: tmp,
        model: "gemini-4-argon-high",
        effort: "high",
        env: { HOME: tmp },
      },
      context: {
        taskId: "ISS-42",
        paperclipWake: {
          reason: "issue_assigned",
          issue: { id: "ISS-42", identifier: "BAP-42", title: "Ship Antigravity adapter" },
        },
      },
      authToken: "secret-run-jwt",
      onLog: async (_stream, chunk) => {
        logs.push(chunk);
      },
      onSpawn: async (meta) => {
        spawnedPid = meta.pid;
      },
    });

    expect(spawnedPid).toBeGreaterThan(0);
    expect(res.exitCode).toBe(0);
    expect(res.sessionId).toBe("fresh-conv-123");
    expect(res.summary).toBe("Done task ISS-42");
    expect(res.usage).toEqual({
      inputTokens: 120,
      outputTokens: 40,
      cachedInputTokens: 5,
    });
    expect(logs.join("")).toContain("retrying with a fresh session");

    const argFiles = (await readdir(tmp)).filter((f) => f.startsWith("args-"));
    const argLists = await Promise.all(argFiles.map(async (f) => (await readFile(path.join(tmp, f), "utf8")).trim().split("\n")));
    const fresh = argLists.find((list) => !list.includes("--conversation"));
    expect(fresh?.slice(0, 4)).toEqual(["--input-format", "stream-json", "--output-format", "stream-json"]);
    expect(fresh?.at(-1)).toBe("--print=");
    expect(argLists.flat().some((arg) => arg.includes("BAP-42"))).toBe(false);
    const message = JSON.parse(await readFile(path.join(tmp, "stdin.txt"), "utf8"));
    expect(message.event).toBe("user");
    expect(message.message.role).toBe("user");
    expect(message.message.content).toContain("BAP-42 — Ship Antigravity adapter");
  });

  it("starts a fresh conversation when the workspace moved, and honours timeoutSec 0", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-cwd-"));
    const fakeBin = path.join(tmp, "fake-agy.sh");
    await writeFile(
      fakeBin,
      [
        "#!/usr/bin/env bash",
        "printf '%s\\n' \"$@\" > \"$(dirname \"$0\")/args.txt\"",
        "cat > /dev/null",
        "echo '{\"event\":\"result\",\"result\":{\"conversation_id\":\"new-conv\",\"status\":\"SUCCESS\",\"response\":\"ok\"}}'",
      ].join("\n"),
    );
    await chmod(fakeBin, 0o755);
    const workspace = path.join(tmp, "new-workspace");
    const logs: string[] = [];
    const res = await execute({
      runId: "run-100",
      agent: { id: "agent-1", companyId: "comp-1", name: "Builder", adapterType: "antigravity_local", adapterConfig: {} },
      runtime: {
        sessionId: "old-conv",
        sessionParams: { sessionId: "old-conv", cwd: path.join(tmp, "old-workspace") },
        sessionDisplayId: "old-conv",
        taskKey: null,
      },
      config: { command: fakeBin, cwd: workspace, timeoutSec: 0, env: { HOME: tmp } },
      context: {},
      onLog: async (_stream, chunk) => {
        logs.push(chunk);
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.sessionId).toBe("new-conv");
    expect(res.sessionParams).toMatchObject({ sessionId: "new-conv", cwd: workspace });
    expect(await readFile(path.join(tmp, "args.txt"), "utf8")).not.toContain("--conversation");
    expect(logs.join("")).toContain('Conversation "old-conv" started in');
    expect(logs.join("")).toContain("timeout=0s");
  });

  it("tells people to install agy when it is missing, on Test and on a run", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-missing-"));
    const config = { command: "agy-not-installed-here", cwd: tmp, env: { HOME: tmp } };
    const envTest = await testEnvironment({ companyId: "c1", adapterType: "antigravity_local", config });
    expect(envTest.status).toBe("fail");
    const missing = envTest.checks.find((c) => c.code === "antigravity_cli_missing");
    expect(missing?.message).toContain("not installed");
    expect(missing?.hint).toContain("kyoube harness install agy");

    await expect(
      execute({
        runId: "run-1",
        agent: { id: "a1", companyId: "c1", name: "A", adapterType: "antigravity_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config,
        context: {},
        onLog: async () => {},
      }),
    ).rejects.toThrow("kyoube harness install agy");
  });

  it("says how to sign in when agy is not signed in", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-noauth-"));
    const fakeBin = path.join(tmp, "fake-agy.sh");
    // What agy 1.4.12 prints in print mode with no sign-in.
    await writeFile(
      fakeBin,
      [
        "#!/usr/bin/env bash",
        "cat > /dev/null",
        "echo '{\"event\":\"result\",\"result\":{\"conversation_id\":\"\",\"status\":\"ERROR\",\"response\":\"\",\"error\":\"authentication failed or timed out\",\"finished_reason\":\"error\"}}'",
        "echo \"Error: authentication required. Run 'agy' to log in, then retry.\" >&2",
        "exit 1",
      ].join("\n"),
    );
    await chmod(fakeBin, 0o755);
    const res = await execute({
      runId: "run-2",
      agent: { id: "a1", companyId: "c1", name: "A", adapterType: "antigravity_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { command: fakeBin, cwd: tmp, env: { HOME: tmp } },
      context: {},
      onLog: async () => {},
    });
    expect(res.exitCode).toBe(1);
    expect(res.errorCode).toBe("antigravity_auth_required");
    expect(res.errorMessage).toContain("not signed in");
    expect(res.errorMessage).toContain("choose Google OAuth");
  });

  it("keeps the server's database and auth secrets out of the child and out of run metadata", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-secrets-"));
    const fakeBin = path.join(tmp, "fake-agy.sh");
    await writeFile(
      fakeBin,
      [
        "#!/usr/bin/env bash",
        "cat > /dev/null",
        "env > \"$(dirname \"$0\")/child-env.txt\"",
        "echo '{\"event\":\"result\",\"result\":{\"conversation_id\":\"c\",\"status\":\"SUCCESS\",\"response\":\"ok\"}}'",
      ].join("\n"),
    );
    await chmod(fakeBin, 0o755);
    const serverEnv: Record<string, string> = {
      DATABASE_URL: "postgres://paperclip:dbpass-1@db:5432/paperclip",
      KYOUBE_DATABASE_URL: "postgres://kyoube:dbpass-2@db:5432/kyoube",
      BETTER_AUTH_SECRET: "auth-secret-3",
      BETTER_AUTH_URL: "http://auth.example",
      KYOUBE_BOARD_API_KEY: "board-key-4",
      POSTGRES_PASSWORD: "pg-pass-5",
      POSTGRES_USER: "pg-user-6",
      KEEP_ME_VISIBLE_TO_CHILD: "kept",
    };
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(serverEnv)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    const metas: Array<{ env?: Record<string, string>; args?: string[] }> = [];
    try {
      await execute({
        runId: "run-secrets",
        agent: { id: "a1", companyId: "c1", name: "A", adapterType: "antigravity_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: {
          command: fakeBin,
          cwd: tmp,
          env: { HOME: tmp, SOME_SERVICE: "postgres://u:svc-secret-7@h/db" },
          extraArgs: ["--db", "postgres://u:arg-secret-8@h/db"],
        },
        context: {},
        onLog: async () => {},
        onMeta: async (meta) => {
          metas.push(meta as { env?: Record<string, string>; args?: string[] });
        },
      });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    const childEnv = await readFile(path.join(tmp, "child-env.txt"), "utf8");
    const childKeys = childEnv.split("\n").map((l) => l.split("=")[0]);
    for (const key of [
      "DATABASE_URL",
      "KYOUBE_DATABASE_URL",
      "BETTER_AUTH_SECRET",
      "BETTER_AUTH_URL",
      "KYOUBE_BOARD_API_KEY",
      "POSTGRES_PASSWORD",
      "POSTGRES_USER",
    ]) {
      expect(childKeys).not.toContain(key);
    }
    expect(childKeys).toContain("KEEP_ME_VISIBLE_TO_CHILD");

    const logged = JSON.stringify(metas);
    for (const secret of ["dbpass-1", "dbpass-2", "auth-secret-3", "board-key-4", "pg-pass-5", "svc-secret-7", "arg-secret-8"]) {
      expect(logged).not.toContain(secret);
    }
    // Only what the adapter sets itself is reported, not the inherited server env.
    expect(metas[0]?.env).not.toHaveProperty("KEEP_ME_VISIBLE_TO_CHILD");
    expect(metas[0]?.env).toHaveProperty("PAPERCLIP_AGENT_ID", "a1");
    // The URL keeps its scheme, user and host so the line stays useful.
    expect(metas[0]?.env?.SOME_SERVICE).toMatch(/^postgres:\/\/u:.+@h\/db$/);
  });

  it("keeps credentials in a repository URL out of the run metadata's context", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-ctx-"));
    const fakeBin = path.join(tmp, "fake-agy.sh");
    await writeFile(
      fakeBin,
      ["#!/usr/bin/env bash", "cat > /dev/null", "echo '{\"event\":\"result\",\"result\":{\"status\":\"SUCCESS\",\"response\":\"ok\"}}'"].join("\n"),
    );
    await chmod(fakeBin, 0o755);
    const context = {
      paperclipWorkspace: { cwd: tmp, repoUrl: "https://bot:ghp-token-1@github.com/org/repo.git" },
      paperclipWorkspaces: [
        { cwd: tmp, repoUrl: "https://bot:ghp-token-2@github.com/org/other.git" },
        { cwd: tmp, repoUrl: "https://github.com/org/plain.git" },
      ],
    };
    const metas: unknown[] = [];
    await execute({
      runId: "run-ctx",
      agent: { id: "a1", companyId: "c1", name: "A", adapterType: "antigravity_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { command: fakeBin, cwd: tmp, env: { HOME: tmp } },
      context,
      onLog: async () => {},
      onMeta: async (meta) => {
        metas.push(meta);
      },
    });
    const payload = JSON.stringify(metas);
    expect(payload).not.toContain("ghp-token-1");
    expect(payload).not.toContain("ghp-token-2");
    expect(payload).toContain("https://bot:***REDACTED***@github.com/org/repo.git");
    expect(payload).toContain("https://github.com/org/plain.git");
    // The original context is not changed.
    expect(context.paperclipWorkspace.repoUrl).toContain("ghp-token-1");
  });

  it("reports a run the system killed with a signal as failed", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-signal-"));
    const fakeBin = path.join(tmp, "fake-agy.sh");
    await writeFile(fakeBin, ["#!/usr/bin/env bash", "cat > /dev/null", "kill -KILL $$"].join("\n"));
    await chmod(fakeBin, 0o755);
    const res = await execute({
      runId: "run-sig",
      agent: { id: "a1", companyId: "c1", name: "A", adapterType: "antigravity_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { command: fakeBin, cwd: tmp, env: { HOME: tmp } },
      context: {},
      onLog: async () => {},
    });
    expect(res.exitCode).toBeNull();
    expect(res.signal).toBe("SIGKILL");
    expect(res.errorMessage).toContain("terminated by SIGKILL");
  });

  it("keeps the conversation when a run times out", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-timeout-"));
    const fakeBin = path.join(tmp, "fake-agy.sh");
    await writeFile(
      fakeBin,
      [
        "#!/usr/bin/env bash",
        "cat > /dev/null",
        "echo '{\"event\":\"init\",\"conversation_id\":\"slow-conv\",\"init\":{}}'",
        "sleep 30",
      ].join("\n"),
    );
    await chmod(fakeBin, 0o755);
    const res = await execute({
      runId: "run-to",
      agent: { id: "a1", companyId: "c1", name: "A", adapterType: "antigravity_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { command: fakeBin, cwd: tmp, timeoutSec: 1, graceSec: 1, env: { HOME: tmp } },
      context: {},
      onLog: async () => {},
    });
    expect(res.timedOut).toBe(true);
    expect(res.sessionId).toBe("slow-conv");
    expect(res.sessionParams).toMatchObject({ sessionId: "slow-conv", cwd: tmp });
  });

  it("leaves no kill timer behind when a run is stopped twice", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const controller = new AbortController();
      const done = runChildProcess("sleep", ["30"], {
        cwd: os.tmpdir(),
        env: { PATH: process.env.PATH ?? "" },
        timeoutSec: 1,
        graceSec: 5,
        signal: controller.signal,
        onLog: async () => {},
      });
      controller.abort();
      await vi.advanceTimersByTimeAsync(1000);
      const result = await done;
      expect(result.timedOut).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not read the agent's own output as a stale conversation or a missing sign-in", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-agentout-"));
    const fakeBin = path.join(tmp, "fake-agy.sh");
    await writeFile(
      fakeBin,
      [
        "#!/usr/bin/env bash",
        "printf 'x\\n' >> \"$(dirname \"$0\")/calls.txt\"",
        "cat > /dev/null",
        "echo '{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"keep-conv\",\"step_index\":1,\"step_type\":\"agent_response\",\"text_delta\":\"the log says conversation not found and a tool replied unauthenticated\"}}'",
        "echo '{\"event\":\"result\",\"result\":{\"conversation_id\":\"keep-conv\",\"status\":\"ERROR\",\"response\":\"conversation not found, unauthenticated\",\"error\":\"the tests failed\"}}'",
        "exit 1",
      ].join("\n"),
    );
    await chmod(fakeBin, 0o755);
    const res = await execute({
      runId: "run-out",
      agent: { id: "a1", companyId: "c1", name: "A", adapterType: "antigravity_local", adapterConfig: {} },
      runtime: { sessionId: "keep-conv", sessionParams: { sessionId: "keep-conv" }, sessionDisplayId: null, taskKey: null },
      config: { command: fakeBin, cwd: tmp, env: { HOME: tmp } },
      context: {},
      onLog: async () => {},
    });
    expect((await readFile(path.join(tmp, "calls.txt"), "utf8")).trim().split("\n")).toHaveLength(1);
    expect(res.sessionId).toBe("keep-conv");
    expect(res.clearSession).toBe(false);
    expect(res.errorCode).toBeNull();
    expect(res.errorMessage).toBe("the tests failed");
  });

  it("reads an error the result event reports as error_message too", () => {
    const result = (error_message: string) => JSON.stringify({ event: "result", result: { status: "ERROR", error_message } });
    expect(isAntigravitySessionUnrecoverableError(result("conversation x not found"), "")).toBe(true);
    expect(detectAntigravityAuthRequired(result("not logged in"), "")).toBe(true);
  });

  it("still detects stderr, plain stdout lines and the result event's error", () => {
    const result = (error: string) => JSON.stringify({ event: "result", result: { status: "ERROR", error } });
    expect(isAntigravitySessionUnrecoverableError("", "Error: conversation x not found")).toBe(true);
    expect(isAntigravitySessionUnrecoverableError("Error: no such conversation\n", "")).toBe(true);
    expect(isAntigravitySessionUnrecoverableError(result("conversation x not found"), "")).toBe(true);
    expect(detectAntigravityAuthRequired(result("authentication failed: unauthenticated"), "")).toBe(true);
    expect(detectAntigravityAuthRequired("Not logged in\n", "")).toBe(true);
    expect(
      detectAntigravityAuthRequired(
        JSON.stringify({ event: "step_update", step_update: { text_delta: "unauthenticated" } }),
        "",
      ),
    ).toBe(false);
  });

  it("keeps a multi-byte character that arrives split across two chunks", async () => {
    const script = [
      "const b = Buffer.from('caf\u00e9 \u65e5\u672c', 'utf8');",
      "const cut = b.indexOf(0xc3) + 1;",
      "const w = (s, buf) => new Promise((r) => s.write(buf, r));",
      "(async () => {",
      "  await w(process.stdout, b.subarray(0, cut));",
      "  await new Promise((r) => setTimeout(r, 50));",
      "  await w(process.stdout, b.subarray(cut));",
      "  await w(process.stderr, b.subarray(0, cut));",
      "  await new Promise((r) => setTimeout(r, 50));",
      "  await w(process.stderr, b.subarray(cut));",
      "})();",
    ].join("\n");
    const logged: string[] = [];
    const result = await runChildProcess(process.execPath, ["-e", script], {
      cwd: os.tmpdir(),
      env: { PATH: process.env.PATH ?? "" },
      timeoutSec: 20,
      graceSec: 1,
      onLog: async (_stream, chunk) => {
        logged.push(chunk);
      },
    });
    expect(result.stdout).toBe("caf\u00e9 \u65e5\u672c");
    expect(result.stderr).toBe("caf\u00e9 \u65e5\u672c");
    expect(logged.join("")).not.toContain("\ufffd");
  });

  it("runs in the core's workspace over config.cwd, except for an agent home", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-ws-"));
    const fakeBin = path.join(tmp, "fake-agy.sh");
    await writeFile(
      fakeBin,
      ["#!/usr/bin/env bash", "cat > /dev/null", "pwd -P > \"$(dirname \"$0\")/pwd-$AGY_CASE.txt\"", "echo '{\"event\":\"result\",\"result\":{\"status\":\"SUCCESS\",\"response\":\"ok\"}}'"].join("\n"),
    );
    await chmod(fakeBin, 0o755);
    const configured = path.join(tmp, "configured");
    const coreWorkspace = path.join(tmp, "core-workspace");
    const agentHome = path.join(tmp, "agent-home");
    const run = async (name: string, source: string) =>
      execute({
        runId: `run-${name}`,
        agent: { id: "a1", companyId: "c1", name: "A", adapterType: "antigravity_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command: fakeBin, cwd: configured, env: { HOME: tmp, AGY_CASE: name } },
        context: { paperclipWorkspace: { cwd: source === "agent_home" ? agentHome : coreWorkspace, source } },
        onLog: async () => {},
      });
    await run("project", "project_primary");
    await run("home", "agent_home");
    const real = async (p: string) => (await import("node:fs/promises")).realpath(p);
    expect((await readFile(path.join(tmp, "pwd-project.txt"), "utf8")).trim()).toBe(await real(coreWorkspace));
    expect((await readFile(path.join(tmp, "pwd-home.txt"), "utf8")).trim()).toBe(await real(configured));
  });

  it("hands the core's workspace id to the agent as PAPERCLIP_WORKSPACE_ID (the core's key is workspaceId)", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "agy-wsid-"));
    const fakeBin = path.join(tmp, "fake-agy-env");
    await writeFile(
      fakeBin,
      ["#!/usr/bin/env bash", "cat > /dev/null", "printf '%s' \"$PAPERCLIP_WORKSPACE_ID\" > \"$(dirname \"$0\")/ws-id.txt\"", "echo '{\"event\":\"result\",\"result\":{\"status\":\"SUCCESS\",\"response\":\"ok\"}}'"].join("\n"),
    );
    await chmod(fakeBin, 0o755);
    await execute({
      runId: "run-ws",
      agent: { id: "a1", companyId: "c1", name: "A", adapterType: "antigravity_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { command: fakeBin, cwd: tmp, env: { HOME: tmp } },
      context: { paperclipWorkspace: { cwd: tmp, source: "project_primary", workspaceId: "ws-123" } },
      onLog: async () => {},
    });
    expect((await readFile(path.join(tmp, "ws-id.txt"), "utf8")).trim()).toBe("ws-123");
  });

  it("builds wake prompt with issue details and runtime env notes", () => {
    const prompt = buildPrompt(
      {
        runId: "r1",
        agent: { id: "a1", companyId: "c1", name: "Coder", adapterType: "antigravity_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: {},
        context: {
          paperclipWake: {
            reason: "issue_commented",
            issue: { id: "i1", identifier: "BAP-1", title: "Fix bug", description: "Details here" },
          },
        },
        onLog: async () => {},
      },
      {},
      { PAPERCLIP_API_URL: "http://127.0.0.1:3100", PAPERCLIP_RUN_ID: "r1" },
    );
    expect(prompt).toContain("BAP-1 — Fix bug");
    expect(prompt).toContain("Details here");
    expect(prompt).toContain("PAPERCLIP_API_URL, PAPERCLIP_RUN_ID");
  });
});
