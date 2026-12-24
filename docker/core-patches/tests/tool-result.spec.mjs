import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Core 2026.1207.0 (ghcr.io/paperclipai/paperclip:2026.1207.0, /app/server/dist), byte-exact, nothing
// edited: routes/tool-gateway.js, the tools/call branch of the agents' MCP gateway, regenerated with
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1207.0 -c 'dd if=/app/server/dist/routes/tool-gateway.js bs=1 skip=7103 count=2574 status=none' > tests/fixtures/tool-result-call-2026.1207.0.js
// The upstream sample is the same statements of PR #23577's head, compiled with the core's tsc settings.
// The first test checks both sha256s, so a hand edit is noticed.
const FIXTURES = {
  "tool-result-call-2026.1207.0.js": "a8e3834e7a21bf64f6fdadc0ebdd71ceced40a0121017d279409b266d5998cf1",
  "tool-result-call-upstream-23577.js": "9c9161d7ffaabd0521cbe9c86d6f3016699b90997a51ae1bf05c37f41f419940",
};
const read = (name) => readFile(path.join(HERE, "fixtures", name), "utf8");
const CALL = await read("tool-result-call-2026.1207.0.js");
const UPSTREAM = await read("tool-result-call-upstream-23577.js");

const entry = PATCHES.find((patch) => patch.id === "mcp-tool-result-structured-content");

/** The core's code with the entry applied. */
const patched = () => applyToText(CALL, entry).text;

/** What the MCP specification lets a tool result carry (CallToolResult): structuredContent is an object or is absent. */
const CallToolResult = z.object({
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  isError: z.boolean().optional(),
});

/** Runs the tools/call branch in `code` for a tool that answered `result`, and gives the MCP result sent to the agent. */
async function call(code, result) {
  let sent;
  const scope = {
    body: { method: "tools/call", params: { name: "kyoube_apps_data_query", arguments: {} } },
    id: 1,
    req: { headers: {} },
    res: { json: (value) => { sent = value; }, status: () => ({ json: (value) => { sent = value; } }) },
    locator: {},
    headers: {},
    token: "token",
    cancellableRequest: (_req, _res, run) => run(undefined),
    toolGateway: { executeTool: async () => ({ result }) },
  };
  const AsyncFunction = (async () => {}).constructor;
  await new AsyncFunction(...Object.keys(scope), code)(...Object.values(scope));
  // As the agent receives it: through JSON, where an undefined field is absent.
  return JSON.parse(JSON.stringify(sent)).result;
}

/** What a KyoubeAI plugin tool's answer looks like at this point: the registry's envelope, which has no `data` of its own. */
const PLUGIN_ANSWER = { pluginId: "p1", toolName: "data_query", result: { content: "2 rows", data: { rows: [1, 2] } } };

describe("mcp-tool-result-structured-content", () => {
  it("runs on the core's and the upstream fix's own code", () => {
    for (const [name, text] of [["tool-result-call-2026.1207.0.js", CALL], ["tool-result-call-upstream-23577.js", UPSTREAM]]) {
      expect(createHash("sha256").update(text).digest("hex"), name).toBe(FIXTURES[name]);
    }
  });

  it("the unpatched core answers a plugin tool's call with a result the MCP specification refuses", async () => {
    const result = await call(CALL, PLUGIN_ANSWER);
    expect(result.structuredContent).toBeNull();
    expect(CallToolResult.safeParse(result).success).toBe(false);
  });

  it("is a temporary entry for upstream PR #23577 on the served route", () => {
    expect(entry).toBeDefined();
    expect(entry.standing).toBeUndefined();
    expect(entry.upstream).toBe("https://github.com/paperclipai/paperclip/pull/23577");
    expect(entry.files).toEqual(["server/dist/routes/tool-gateway.js"]);
    expect(entry.expect).toBe(1);
  });

  it("a plugin tool's answer reaches the agent as a valid result with its text whole", async () => {
    const result = await call(patched(), PLUGIN_ANSWER);
    expect(CallToolResult.safeParse(result).success).toBe(true);
    expect(result).toEqual({ content: [{ type: "text", text: JSON.stringify(PLUGIN_ANSWER) }], isError: false });
  });

  it("an object payload still arrives as structuredContent", async () => {
    const result = await call(patched(), { content: "ok", data: { cases: [1] } });
    expect(result).toEqual({ content: [{ type: "text", text: "ok" }], structuredContent: { cases: [1] }, isError: false });
  });

  it.each([["a list", ["a"]], ["text", "a"], ["a number", 0], ["null", null]])("%s as payload is left out, and the result stays valid", async (_name, data) => {
    const result = await call(patched(), { content: "ok", data });
    expect(result).not.toHaveProperty("structuredContent");
    expect(CallToolResult.safeParse(result).success).toBe(true);
  });

  it("a tool that answered nothing gives a valid result", async () => {
    const result = await call(patched(), undefined);
    expect(result).toEqual({ content: [{ type: "text", text: "null" }], isError: false });
  });

  it("matches the core once, and nothing once patched or once upstream carries its fix", () => {
    expect(countMatches(CALL, entry.pattern)).toBe(1);
    expect(countMatches(patched(), entry.pattern)).toBe(0);
    expect(countMatches(UPSTREAM, entry.pattern)).toBe(0);
    expect(countMatches(UPSTREAM, entry.upstreamFix)).toBe(1);
    expect(countMatches(CALL, entry.upstreamFix)).toBe(0);
    expect(countMatches(patched(), entry.upstreamFix)).toBe(0);
  });
});
