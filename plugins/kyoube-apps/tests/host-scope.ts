// tests/host-scope.ts
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";

/** The install id the host names the plugin by in its refusals (never the plugin key). */
export const PLUGIN_INSTALL_ID = "23fcbe99-8e1c-47e9-94a3-00c936950986";

/**
 * The plugin host's invocation-scope gate, as core 2026.1117.0 (and 2026.1023.0) applies it to a
 * worker's company-scoped calls (`config.get`, `secrets.resolve`, `activity.log`, …). The SDK's
 * test harness does not model it, so without this a suite cannot see a call the real host refuses.
 *
 * - A host call that names a company (an action, a data read, a tool, an event, an API request)
 *   opens an invocation (`invoke`); the worker's SDK tags every call made in its async context with
 *   the invocation's id, and the host closes it when the call settles (an event's, after a TTL).
 * - A call tagged with a closed or unknown id is refused: "missing, expired, or unknown invocation
 *   scope". So is one naming another company than the invocation's.
 * - A call made with no invocation (`outside`: a job, `setup`, a timer) is "proactive": the host
 *   lets it act only on a company with stored plugin settings, and refuses the rest ("company
 *   context is required", or the missing-scope reason while any invocation is open).
 * - A call in neither (a test that drives a service directly) is not modelled, and goes through.
 *
 * Read from `server/dist/services/plugin-worker-manager.js` (`contextForWorkerMessage`) and
 * `packages/plugins/sdk/dist/host-client-factory.js` (`requireInvocationCompanyScope`,
 * `resolveRequiredCompanyId`). The worker receives the refusal as a `JsonRpcCallError` with code
 * INVOCATION_SCOPE_DENIED (-32005) and the host's message, which names the plugin by its install id.
 */
export function createHostScope(pluginId = PLUGIN_INSTALL_ID) {
  const tagged = new AsyncLocalStorage<{ id: string } | { outside: true }>();
  const open = new Map<string, string>();
  const stored = new Map<string, Record<string, unknown>>();
  const made: Array<{ method: string; companyId: string | null; refused: boolean }> = [];

  const refuse = (method: string, reason: string): never => {
    throw new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED, message: `Plugin "${pluginId}" is not allowed to perform "${method}": ${reason}` });
  };
  const MISSING = "the worker referenced a missing, expired, or unknown invocation scope";

  /** Throws as the host does when `method` may not act on `companyId` from the caller's context. */
  function verdict(method: string, companyId: string): void {
    const context = tagged.getStore();
    if (!context) return;
    if ("outside" in context) {
      if (stored.has(companyId)) return;
      refuse(method, open.size > 0 ? MISSING : "company context is required");
    }
    const scoped = open.get((context as { id: string }).id);
    if (scoped === undefined) refuse(method, MISSING);
    if (scoped !== companyId) refuse(method, `requested company "${companyId}" but the current invocation is scoped to company "${scoped}"`);
  }
  function check(method: string, companyId: string): void {
    try {
      verdict(method, companyId);
      made.push({ method, companyId, refused: false });
    } catch (error) {
      made.push({ method, companyId, refused: true });
      throw error;
    }
  }

  return {
    /** Stores a company's plugin settings, which also lets jobs act on that company. */
    store(companyId: string, settings: Record<string, unknown>): void {
      stored.set(companyId, settings);
    },
    /** Runs `fn` as the host runs a call scoped to `companyId`: the invocation closes when it settles. */
    async invoke<T>(companyId: string, fn: () => Promise<T> | T): Promise<T> {
      const id = randomUUID();
      open.set(id, companyId);
      try {
        return await tagged.run({ id }, fn);
      } finally {
        open.delete(id);
      }
    },
    /** Runs `fn` as the host runs a job or `setup`: with no invocation. */
    outside<T>(fn: () => T): T {
      return tagged.run({ outside: true }, fn);
    },
    /** How many `method` calls for `companyId` reached the host, refused or not. */
    calls(method: string, companyId: string): number {
      return made.filter((call) => call.method === method && call.companyId === companyId).length;
    },
    /** `ctx.config.get` as the host answers it: the stored settings, `{}` when there are none. */
    configGet: async (companyId: string): Promise<Record<string, unknown>> => {
      check("config.get", companyId);
      return stored.get(companyId) ?? {};
    },
    /** Wraps any company-scoped host call in the same check. */
    gate<A extends unknown[], R>(method: string, companyOf: (...args: A) => string, fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
      return async (...args: A) => {
        check(method, companyOf(...args));
        return fn(...args);
      };
    },
  };
}

export type HostScope = ReturnType<typeof createHostScope>;
