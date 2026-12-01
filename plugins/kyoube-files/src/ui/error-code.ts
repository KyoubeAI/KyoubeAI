import { bridgeErrorMessage, errorCodeFrom as errorCodeAmong } from "@kyoube/plugin-kit/ui";

const KNOWN_CODES = ["forbidden", "not_found", "invalid", "conflict", "exists", "limit"] as const;

/**
 * The worker's own `<code>: <text>` code, found as the leftmost known code
 * token in the message (the host may prefix the text and its own `code` field
 * is a transport code, never the worker's). `"error"` when none is present.
 * The kit's `errorCodeFrom`, with the Files plugin's codes.
 */
export function errorCodeFrom(error: unknown): string {
  return errorCodeAmong(error, KNOWN_CODES);
}

/** The text a banner shows for a failed action: the worker's sentence without the host's wrapping and the code prefix. */
export function errorText(error: unknown): string {
  const message = bridgeErrorMessage(error);
  const code = errorCodeFrom(error);
  if (code === "error") return message;
  const index = message.indexOf(`${code}: `);
  return index === -1 ? message : message.slice(index + code.length + 2);
}
