/**
 * The message text of a rejected host bridge call (ruling P3-R17). A rejection from
 * `usePluginAction` is *not* an `Error`: upstream's `extractBridgeError` (`ui/src/plugins/bridge.ts`)
 * returns a plain object literal `{ code, message, details }` — `PluginBridgeError` is an interface,
 * with no class behind it — so `String(error)` on one renders "[object Object]" and loses the
 * worker's wording entirely. The worker's own message travels verbatim in `message` (the worker
 * answers with `createErrorResponse(id, code, err.message)` and the server copies that into the 502
 * body), and `details` carries the JSON-RPC `data`, which the worker never sets — so `message` is
 * the one field to read. Anything with no usable message reads "error" rather than a stringified
 * object.
 */
export function bridgeErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || "error";
  if (typeof error === "string") return error || "error";
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return "error";
}

/**
 * The worker's own error code in a bridge error, one of `knownCodes` (the plugin's), or `"error"`
 * when none is present. The worker throws `<code>: <text>`, but the host's rejection object's own
 * `code` is a transport code (`WORKER_ERROR`, `TIMEOUT`, …), never the worker's, and the host may
 * also wrap the text with its own prefix (e.g. "Plugin action failed: forbidden: …") — so the code
 * is not reliably the text before the first colon, nor the rejection's own `code` field. Instead,
 * the whole message is searched for the first (leftmost) known code, matched as a whole word.
 */
export function errorCodeFrom(error: unknown, knownCodes: readonly string[]): string {
  const message = bridgeErrorMessage(error);
  let bestIndex = -1;
  let bestCode = "error";
  for (const code of knownCodes) {
    const match = new RegExp(`\\b${code}\\b`).exec(message);
    if (match && (bestIndex === -1 || match.index < bestIndex)) {
      bestIndex = match.index;
      bestCode = code;
    }
  }
  return bestCode;
}
