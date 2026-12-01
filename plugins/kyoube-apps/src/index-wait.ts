import { AsyncLocalStorage } from "node:async_hooks";

/**
 * How long the schema changes made inside one call wait for a build of their table's index, when the
 * call's host gives up sooner than the gate would (DataIndexGate in src/db/data-indexes.ts; an agent's
 * tool call, src/tool-runtime.ts). Here and not beside the gate: the manifest bundle reaches
 * tool-runtime.ts, and data-indexes.ts imports `pg`, which the manifest must not carry
 * (manifest-guard.mjs). This module imports nothing but Node's own.
 */
const callWait = new AsyncLocalStorage<number>();

/**
 * Runs `work` with every schema change in it waiting at most `ms` for a build of its table's index
 * (and never longer than the gate's own bound): for a call whose host gives up sooner than the gate
 * would, so that its caller hears the gate's conflict and not the host's timeout.
 */
export function withIndexWait<T>(ms: number, work: () => Promise<T>): Promise<T> {
  return callWait.run(ms, work);
}

/** The wait `withIndexWait` set for the call this runs in, if any. */
export function indexWaitBound(): number | undefined {
  return callWait.getStore();
}
