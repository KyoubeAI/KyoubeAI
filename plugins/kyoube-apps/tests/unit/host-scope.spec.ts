import { describe, expect, it } from "vitest";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { isNoBackgroundAccess } from "../../src/host-scope.js";
import manifest from "../../src/manifest.js";
import { createScopedHarness } from "../host-scope.js";

/** A refusal as the host words it (packages/plugins/sdk/dist/host-client-factory.js, core 2026.1117.0). */
const refusal = (reason: string) => new JsonRpcCallError({
  code: PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED,
  message: `Plugin "23fcbe99-8e1c-47e9-94a3-00c936950986" is not allowed to perform "config.get": ${reason}`,
});

describe("isNoBackgroundAccess: which host refusals mean the company is not served outside a request", () => {
  it("matches the two reasons a call outside a request gets for a company with no stored settings", () => {
    expect(isNoBackgroundAccess(refusal("company context is required"))).toBe(true);
    expect(isNoBackgroundAccess(refusal("the worker referenced a missing, expired, or unknown invocation scope"))).toBe(true);
  });

  it("does not match a refusal naming another company than the request's, or any other error", () => {
    expect(isNoBackgroundAccess(refusal('requested company "c1" but the current invocation is scoped to company "c2"'))).toBe(false);
    expect(isNoBackgroundAccess(refusal('the current invocation is scoped to company "c2"'))).toBe(false);
    expect(isNoBackgroundAccess(new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "company context is required" }))).toBe(false);
    expect(isNoBackgroundAccess(new Error("company context is required"))).toBe(false);
    expect(isNoBackgroundAccess(null)).toBe(false);
  });
});

describe("createScopedHarness: the SDK harness with the host's gate on jobs and setup", () => {
  function withJob(job: (ctx: ReturnType<typeof createScopedHarness>["ctx"]) => Promise<unknown>) {
    const harness = createScopedHarness({ manifest });
    const seen: unknown[] = [];
    harness.ctx.jobs.register("probe", async () => { seen.push(await job(harness.ctx).then(() => "ok", (error: Error) => error.message)); });
    return { harness, run: async () => { await harness.runJob("probe"); return seen.pop(); } };
  }

  it("refuses a job's call naming a company with no stored plugin settings, as the host does", async () => {
    const { harness, run } = withJob((ctx) => ctx.activity.log({ companyId: "c1", message: "m" }));
    expect(await run()).toMatch(/is not allowed to perform "activity.log": company context is required$/);
    harness.host.store("c1", {});
    expect(await run()).toBe("ok");
  });

  it("refuses a job's config.get and secrets.resolve even naming no company, and admits other calls that name none", async () => {
    expect(await withJob((ctx) => ctx.config.get()).run()).toMatch(/"config.get": company context is required$/);
    expect(await withJob((ctx) => ctx.secrets.resolve("ref")).run()).toMatch(/"secrets.resolve": company context is required$/);
    expect(await withJob((ctx) => ctx.activity.log({ message: "m" } as never)).run()).toBe("ok");
  });

  it("keeps the gate in front of a ctx method a test replaces, and lets a call made in neither a job nor setup through", async () => {
    const { harness, run } = withJob((ctx) => ctx.agents.list({ companyId: "c1" }));
    const asked: unknown[] = [];
    harness.ctx.agents.list = (async (input: unknown) => { asked.push(input); return []; }) as never;
    expect(await run()).toMatch(/"agents.list": company context is required$/);
    expect(asked).toEqual([]);
    expect(await harness.ctx.agents.list({ companyId: "c1" })).toEqual([]);
    expect(asked).toEqual([{ companyId: "c1" }]);
  });
});
