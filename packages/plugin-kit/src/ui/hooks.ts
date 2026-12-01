import { useCallback, useRef, useState } from "react";
import { usePluginAction, type PluginActionFn } from "@paperclipai/plugin-sdk/ui";

/**
 * `usePluginAction(key)` as a function whose identity never changes, so it can sit in an effect's
 * dependencies (ruling P1-R15: the host does not guarantee the same action function from one
 * render to the next, and an effect that lists one re-runs whenever it is remade). Each call goes
 * to the action of the latest render.
 */
export function useStableAction(key: string): PluginActionFn {
  const action = usePluginAction(key);
  const latest = useRef(action);
  latest.current = action;
  return useCallback<PluginActionFn>((params) => latest.current(params), []);
}

/**
 * One write at a time for a button or form. `run` calls `fn` unless an earlier call is still pending,
 * in which case it returns `undefined` without calling it, so a double click or a tap that fires
 * twice sends one request. The guard is a ref, not the `busy` state: two clicks in the same tick
 * both see the state of the last render, and only a ref changes between them. A rejection from `fn`
 * is passed on to the caller, and the next `run` is allowed once it settles.
 */
export function useBusy(): { busy: boolean; run<T>(fn: () => Promise<T>): Promise<T | undefined> } {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    if (running.current) return undefined;
    running.current = true;
    setBusy(true);
    try {
      return await fn();
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, []);
  return { busy, run };
}
