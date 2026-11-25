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
