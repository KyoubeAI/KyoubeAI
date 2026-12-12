import { describe, expect, it } from "vitest";
import { createCoreClient } from "../src/core-api.js";

function stubFetch(body: unknown, seen: string[]): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push(`${init?.method ?? "GET"} ${String(url)} ${headers.authorization ?? ""}`);
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

describe("listAgents", () => {
  it("lists a company's agents with their adapter type and status", async () => {
    const seen: string[] = [];
    const client = createCoreClient({
      apiBase: "http://core:3100/",
      apiKey: "k",
      fetchImpl: stubFetch([{ id: "a1", name: "CEO", adapterType: "claude_local", status: "idle", adapterConfig: { env: {} } }], seen),
    });
    expect(await client.listAgents("c 1")).toEqual([{ id: "a1", name: "CEO", adapterType: "claude_local", status: "idle" }]);
    expect(seen).toEqual(["GET http://core:3100/api/companies/c%201/agents Bearer k"]);
  });

  it("names the agent the core's native runner runs (acpx), so doctor can count the agents on its Antigravity", async () => {
    const client = createCoreClient({ apiBase: "http://core:3100", fetchImpl: stubFetch([
      { id: "u1", name: "Up", adapterType: "paperclip_runner", status: "idle", adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-3.8-flash-high" } },
      { id: "c1", name: "Codex", adapterType: "paperclip_runner", status: "idle", adapterConfig: { provider: "codex" } },
      { id: "g1", name: "Old", adapterType: "antigravity_local", status: "idle", adapterConfig: { acpxAgent: "antigravity" } },
    ], []) });
    expect(await client.listAgents("c1")).toEqual([
      { id: "u1", name: "Up", adapterType: "paperclip_runner", status: "idle", acpxAgent: "antigravity" },
      { id: "c1", name: "Codex", adapterType: "paperclip_runner", status: "idle" },
      { id: "g1", name: "Old", adapterType: "antigravity_local", status: "idle" },
    ]);
  });

  it("tolerates an { agents: [...] } envelope", async () => {
    const client = createCoreClient({ apiBase: "http://core:3100", fetchImpl: stubFetch({ agents: [{ id: "a2", adapterType: "pi_local" }] }, []) });
    expect(await client.listAgents("c1")).toEqual([{ id: "a2", name: "", adapterType: "pi_local", status: "" }]);
  });
});
