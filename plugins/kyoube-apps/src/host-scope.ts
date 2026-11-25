import { AsyncLocalStorage } from "node:async_hooks";
import { PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";

/**
 * Whether a host call was refused by the host's invocation scope (`Plugin "…" is not allowed to
 * perform "<method>": …`, code INVOCATION_SCOPE_DENIED).
 *
 * The host lets a worker act on a company inside a call scoped to that company (an action, a data
 * read, a tool, an event, an API request). Outside one (a job, a timer, work that outlives the call
 * that started it), it lets the worker act only on companies with stored plugin settings, and
 * refuses the rest. The same in core 2026.1023.0 and 2026.1117.0.
 */
export function isScopeRefusal(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED;
}

const backgroundWork = new AsyncLocalStorage<true>();

/**
 * Runs `fn` as the plugin's background work: a job, or a fill that outlives the call that started
 * it. The host runs such work with no invocation. The worker SDK keeps its own invocation tag out of
 * the plugin's reach, so the plugin marks this work itself, and BackgroundAccess acts only inside
 * the mark.
 */
export function asBackgroundWork<T>(fn: () => T): T {
  return backgroundWork.run(true, fn);
}

/** Whether the caller is inside `asBackgroundWork`. */
export function inBackgroundWork(): boolean {
  return backgroundWork.getStore() === true;
}

export interface BackgroundAccessLog {
  info(message: string, meta: Record<string, unknown>): void;
  warn(message: string, meta: Record<string, unknown>): void;
}

/**
 * The companies the host would not serve to the plugin's background work, so that a job does not
 * ask again every run for something the host refuses (and logs at error level, "host handler error")
 * every time.
 *
 * The rule:
 * - Only background work (`asBackgroundWork`) is answered from this memory. A call made in a request
 *   always goes to the host, and a refusal met outside a request never colours what a request gets.
 * - The host decides background access once per worker: at worker start (the companies with stored
 *   plugin settings) and again when any company's plugin settings are saved, just before it calls
 *   `onConfigChanged`. So a company it refused stays refused until then, and `forget()` in
 *   `onConfigChanged` (all companies: the host rebuilds the whole set) is the only reset needed; a
 *   worker restart starts with an empty memory.
 * - Only a refusal of a call is remembered, never an answer, and the memory holds company ids alone.
 */
export class BackgroundAccess {
  private readonly refused = new Set<string>();

  constructor(private readonly log?: BackgroundAccessLog) {}

  /** Whether to leave out a host call for `companyId`: in background work, for a company the host refused there. */
  skip(companyId: string): boolean {
    return inBackgroundWork() && this.refused.has(companyId);
  }

  /**
   * Reads an error a host call for `companyId` failed with. Returns true when it is the host
   * withholding the company from work outside a request; the caller then goes on as for a company
   * with nothing stored. Returns false for any other error, which the caller handles as before.
   */
  refusal(companyId: string, method: string, error: unknown): boolean {
    if (!isScopeRefusal(error)) return false;
    if (!inBackgroundWork()) {
      this.log?.warn("the host refused a call made outside the plugin's background work; read as no stored settings", { companyId, method, error: String(error) });
      return true;
    }
    if (!this.refused.has(companyId)) {
      this.refused.add(companyId);
      this.log?.info("no stored plugin settings for this company outside a request; its background AI work waits until a provider is set", { companyId, method, error: String(error) });
    }
    return true;
  }

  /**
   * Makes a host call that gives nothing back (the activity log): left out in background work for a
   * company the host refused there, and a refusal of it read as above.
   */
  async call(companyId: string, method: string, fn: () => Promise<unknown>): Promise<void> {
    if (this.skip(companyId)) return;
    try {
      await fn();
    } catch (error) {
      if (!this.refusal(companyId, method, error)) throw error;
    }
  }

  /** Asks the host again for every company: called when plugin settings were saved. */
  forget(): void {
    this.refused.clear();
  }
}
