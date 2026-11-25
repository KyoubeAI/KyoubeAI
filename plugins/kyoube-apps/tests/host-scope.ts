// tests/host-scope.ts
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";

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

  /**
   * Throws as the host does when `method` may not act on `companyId` (null: the call names no
   * company) from the caller's context. A call that names no company passes the host's gate anywhere,
   * except `config.get` and `secrets.resolve`, which always need a company scope.
   */
  function verdict(method: string, companyId: string | null): void {
    const context = tagged.getStore();
    if (!context) return;
    if (companyId === null && !NEEDS_COMPANY.has(method)) return;
    if ("outside" in context) {
      if (companyId !== null && stored.has(companyId)) return;
      refuse(method, open.size > 0 ? MISSING : "company context is required");
    }
    const scoped = open.get((context as { id: string }).id);
    if (scoped === undefined) refuse(method, MISSING);
    if (companyId !== null && scoped !== companyId) refuse(method, `requested company "${companyId}" but the current invocation is scoped to company "${scoped}"`);
  }
  function check(method: string, companyId: string | null): void {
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
    gate<A extends unknown[], R>(method: string, companyOf: (...args: A) => string | null | undefined, fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
      return async (...args: A) => {
        check(method, companyOf(...args) || null);
        return fn(...args);
      };
    },
  };
}

export type HostScope = ReturnType<typeof createHostScope>;

const NEEDS_COMPANY = new Set(["config.get", "secrets.resolve"]);

type AnyFn = (...args: any[]) => any;
/**
 * The company-scoped host calls the plugin makes: the `ctx` path, the method the worker SDK sends
 * (`worker-rpc-host.js`, core 2026.1117.0) and the company its params name (`params.companyId`,
 * which is what the host's gate reads).
 */
const COMPANY_SCOPED: Array<[path: string, method: string, companyOf: AnyFn]> = [
  ["config.get", "config.get", (companyId) => companyId],
  ["secrets.resolve", "secrets.resolve", (_ref, options) => options?.companyId],
  ["activity.log", "activity.log", (entry) => entry?.companyId],
  ["companies.get", "companies.get", (companyId) => companyId],
  ["agents.list", "agents.list", (input) => input?.companyId],
  ["agents.get", "agents.get", (_agentId, companyId) => companyId],
  ["access.members.list", "access.members.list", (input) => input?.companyId],
  ["projects.list", "projects.list", (input) => input?.companyId],
  ["skills.managed.reconcile", "skills.managed.reconcile", (_skillKey, companyId) => companyId],
  ["issues.get", "issues.get", (_issueId, companyId) => companyId],
  ["issues.create", "issues.create", (input) => input?.companyId],
  ["issues.update", "issues.update", (_issueId, _patch, companyId) => companyId],
  ["issues.requestWakeup", "issues.requestWakeup", (_issueId, companyId) => companyId],
  ["issues.requestConfirmation", "issues.createInteraction", (_issueId, _interaction, companyId) => companyId],
  ["issues.listInteractions", "issues.listInteractions", (_issueId, companyId) => companyId],
  ["issues.listComments", "issues.listComments", (_issueId, companyId) => companyId],
  ["authorization.policies.previewAssignment", "authorization.policies.previewAssignment", (input) => input?.companyId],
];

/**
 * The SDK's test harness with the host's invocation-scope gate on the company-scoped calls the
 * plugin makes (COMPANY_SCOPED). `runJob` runs as the host runs a job, with no invocation; a test
 * runs `setup` the same way with `harness.host.outside(() => plugin.definition.setup(harness.ctx))`.
 * There, a call is admitted only if it names a company with stored plugin settings
 * (`harness.host.store`, none by default) or names no company; `config.get` and `secrets.resolve`
 * always need one. A test that replaces one of these `ctx` methods keeps the gate in front of it.
 *
 * Actions, data reads, API requests and events are not wrapped in an invocation here, so the gate
 * lets their calls through (tests/host-scope.ts, `verdict`); `harness.host.invoke` models one.
 */
export function createScopedHarness(options: Parameters<typeof createTestHarness>[0], host: HostScope = createHostScope()) {
  const harness = createTestHarness(options);
  for (const [path, method, companyOf] of COMPANY_SCOPED) {
    const keys = path.split(".");
    const name = keys.pop()!;
    const owner = keys.reduce<Record<string, any>>((node, key) => node[key], harness.ctx as unknown as Record<string, any>);
    // Each function put here gets its own gate, so a replacement that calls the one it replaced
    // (gated already) is checked twice rather than calling itself.
    const wrap = (fn: AnyFn) => host.gate(method, companyOf, async (...args: unknown[]) => fn.apply(owner, args));
    let gated = wrap(owner[name]);
    Object.defineProperty(owner, name, { get: () => gated, set: (fn: AnyFn) => { gated = wrap(fn); }, enumerable: true, configurable: true });
  }
  const runJob = harness.runJob;
  harness.runJob = (jobKey, partial) => host.outside(() => runJob(jobKey, partial));
  return Object.assign(harness, { host });
}
