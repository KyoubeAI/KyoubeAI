import { bridgeErrorMessage, errorCodeFrom as errorCodeAmong } from "@kyoube/plugin-kit/ui";

const KNOWN_CODES = ["forbidden", "not_found", "limit", "closed", "invalid"] as const;

/**
 * Extracts a known `TerminalErrorCode` from a bridge error, or `"error"` when none is present: the
 * kit's `errorCodeFrom` with the terminal's codes. The worker throws `<code>: <text>`, but the
 * host may wrap the text with its own prefix and its rejection's own `code` is a transport code,
 * so the whole message is searched for the leftmost known code, as a whole word.
 */
export function errorCodeFrom(error: unknown): string {
  return errorCodeAmong(error, KNOWN_CODES);
}

export interface ActionError {
  /** A `TerminalErrorCode`, or `"error"`; the page branches on it (e.g. refresh the list on `not_found`). */
  readonly code: string;
  /** What the banner shows. */
  readonly text: string;
}

/**
 * What a failed action puts in the page's banner. The page used to show only the extracted code
 * ("Error: limit"), throwing away the worker's own sentence — the part that says *which* limit,
 * or *which* session is gone (Phase 1 deferred minor).
 *
 * `hint` is the caller's plainer wording for a role denial: it is used only for `forbidden`, and
 * only where the caller knows the denial can mean nothing else, so a `forbidden` from, say,
 * attaching another user's session is never mislabelled as a role problem.
 */
export function actionErrorFrom(error: unknown, hint?: string): ActionError {
  const code = errorCodeFrom(error);
  const message = bridgeErrorMessage(error);
  return { code, text: hint && code === "forbidden" ? `${hint} (${message})` : `Error: ${message}` };
}
