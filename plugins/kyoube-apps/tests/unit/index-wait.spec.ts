import type { PluginContext } from "@paperclipai/plugin-sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DataIndexBusy, DataIndexGate } from "../../src/db/data-indexes.js";
import { indexWaitBound, withIndexWait } from "../../src/index-wait.js";
import { registerToolHandlers, TOOL_INDEX_WAIT_MS } from "../../src/tool-runtime.js";

describe("how long a schema change waits for an index build, by who asked for it", () => {
  it("is the call's own bound when that is shorter than the gate's, and never longer", async () => {
    const gate = new DataIndexGate(10_000);
    let finish!: () => void;
    const build = gate.build("t", () => new Promise<void>((resolve) => { finish = resolve; }));
    const started = Date.now();
    await expect(withIndexWait(50, () => gate.change(["t"], async () => "changed"))).rejects.toBeInstanceOf(DataIndexBusy);
    expect(Date.now() - started).toBeLessThan(1000);
    const short = new DataIndexGate(50);
    const held = short.build("u", () => new Promise<void>(() => {}));
    void held;
    const longer = Date.now();
    await expect(withIndexWait(10_000, () => short.change(["u"], async () => "changed"))).rejects.toBeInstanceOf(DataIndexBusy);
    expect(Date.now() - longer).toBeLessThan(1000);
    finish();
    await build;
    expect(await gate.change(["t"], async () => "changed")).toBe("changed");
  });

  it("is 5 s for an agent's tool call, which the host's tool gateway gives 10 s in all", async () => {
    const handlers = new Map<string, (params: unknown, runCtx: unknown) => Promise<unknown>>();
    const ctx = {
      tools: { register: (name: string, _declaration: unknown, handler: (params: unknown, runCtx: unknown) => Promise<unknown>) => void handlers.set(name, handler) },
      logger: { warn: () => {} },
    } as unknown as PluginContext;
    let seen: number | undefined;
    registerToolHandlers(ctx, [{ name: "probe", displayName: "Probe", description: "probe", schema: z.object({}), run: async () => { seen = indexWaitBound(); return {}; } }], {});
    expect(await handlers.get("probe")!({}, { agentId: "agent-1", companyId: "company-1", runId: "run-1" })).toMatchObject({ data: {} });
    expect(TOOL_INDEX_WAIT_MS).toBe(5000);
    expect(seen).toBe(TOOL_INDEX_WAIT_MS);
    // Outside a tool call (an action, a data handler, an API route): the gate's own 15 s.
    expect(indexWaitBound()).toBeUndefined();
  });
});
