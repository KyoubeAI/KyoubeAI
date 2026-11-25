import { describe, expect, it } from "vitest";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { isNoBackgroundAccess } from "../../src/host-scope.js";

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
