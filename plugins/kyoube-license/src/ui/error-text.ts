/**
 * The message of a rejected host bridge call. A `usePluginAction` rejection is
 * a plain `{ code, message }` object, not an Error, so `String(error)` would
 * print "[object Object]". Not the kit's `bridgeErrorMessage`: this page says
 * "Something went wrong." where that says "error", and it does not show a bare
 * string rejection.
 */
export function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return "Something went wrong.";
}
