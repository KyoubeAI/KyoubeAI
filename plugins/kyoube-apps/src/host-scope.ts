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

/**
 * The reasons the host gives a call made outside a request for a company it does not serve there
 * (`resolveRequiredCompanyId` and `requireInvocationCompanyScope` in the SDK's
 * host-client-factory.js, core 2026.1117.0 as in 2026.1023.0): "company context is required" when
 * no request is open, the missing-scope reason while another one is. The refusal carries the code and
 * the message `Plugin "<install id>" is not allowed to perform "<method>": <reason>` and nothing else,
 * so the reason is read from the end of the message.
 */
const NO_BACKGROUND_ACCESS = [
  "company context is required",
  "the worker referenced a missing, expired, or unknown invocation scope",
] as const;

/**
 * Whether a host call was refused because the company is not served outside a request. A scope
 * refusal for any other reason (`requested company "X" but the current invocation is scoped to
 * company "Y"`) is not this, and stays an error.
 */
export function isNoBackgroundAccess(error: unknown): boolean {
  if (!isScopeRefusal(error)) return false;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && NO_BACKGROUND_ACCESS.some((reason) => message.endsWith(`: ${reason}`));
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
   * with nothing stored. Returns false for any other error, which the caller rethrows; a scope
   * refusal for another reason (a company other than the request's) is also logged as a warning.
   */
  refusal(companyId: string, method: string, error: unknown): boolean {
    if (!isNoBackgroundAccess(error)) {
      if (isScopeRefusal(error)) this.log?.warn("the host refused a call for a company outside the request's scope", { companyId, method, error: String(error) });
      return false;
    }
    if (!inBackgroundWork()) {
      this.log?.warn("the host refused a call made outside the plugin's background work; read as no stored settings", { companyId, method, error: String(error) });
      return true;
    }
    if (!this.refused.has(companyId)) {
      this.refused.add(companyId);
      // What is known: the host's background set is the companies whose stored settings it listed at
      // worker start or at the last save, and the listing at start is best-effort.
      this.log?.info("the host does not let the plugin's background work act on this company: it has no stored plugin settings, or the host could not read them when the worker started. Its AI columns are not filled and jobs leave out its activity-log lines; the plugin does not ask again until plugin settings are saved or the app restarts, which refreshes that", { companyId, method, error: String(error) });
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
