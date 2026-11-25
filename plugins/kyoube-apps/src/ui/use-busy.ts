import { useCallback, useRef, useState } from "react";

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
