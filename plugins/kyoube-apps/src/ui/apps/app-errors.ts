import { bridgeErrorMessage, errorCodeFrom } from "@kyoube/plugin-kit/ui";
import { DATA_ERROR_CODES } from "../../apps/bridge-rules.js";

/**
 * The codes an app may see in a `kyoube.Error`: every `DataError` code the worker throws, as
 * `<code>: <text>`, and `declined`, the page's own for a download the viewer did not save
 * (download.ts).
 */
const KNOWN_CODES = [...DATA_ERROR_CODES, "declined"] as const;

/**
 * Turns a rejected `apps.data` action into the `{ code, message }` the app
 * sees as a `kyoube.Error`. The rejection is the host's plain
 * `PluginBridgeError` object, whose own `code` is a transport code
 * (`WORKER_ERROR`, `TIMEOUT`, …) and never the worker's — so the message
 * (`bridgeErrorMessage`, which reads that object rather than stringifying it)
 * is searched for the leftmost known `DataError` code token (the kit's
 * `errorCodeFrom`, as the terminal plugin does). The worker's wording reaches
 * the app unedited; it is already trusted to see everything this viewer may see.
 */
export function appErrorPayload(error: unknown): { code: string; message: string } {
  return { code: errorCodeFrom(error, KNOWN_CODES), message: bridgeErrorMessage(error) };
}

/**
 * A refusal as a person reads it: the worker's own words without the `<code>: ` in front of them,
 * and without anything the host put before that (such as "Plugin action failed: "). The code is
 * found as `appErrorPayload` finds it; a message with no known code is shown whole.
 */
export function refusalText(error: unknown): string {
  const message = bridgeErrorMessage(error);
  const code = errorCodeFrom(error, KNOWN_CODES);
  if (code === "error") return message;
  const lead = new RegExp(`\\b${code}: `).exec(message);
  return lead ? message.slice(lead.index + lead[0].length) : message;
}
