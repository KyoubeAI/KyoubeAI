import type { PluginApiRequestInput, PluginApiResponse } from "@paperclipai/plugin-sdk";
import { isManagerRole } from "./roles.js";

export const CLI_OR_ADMIN_FORBIDDEN_MESSAGE = "forbidden: the kyoube CLI's rules token or a company owner or admin is required";

export interface CliOrAdminDeps {
  /** Whether `presented` is the kyoube CLI's rules token (`rulesTokenMatches` on the token's file). */
  tokenMatches(presented: unknown): Promise<boolean>;
  /** The person's company role, read fresh from the core (never a cache), or null when they are not an active member. */
  freshRole(companyId: string, userId: string): Promise<string | null>;
}

/**
 * The check a board route makes before any work when only the kyoube CLI or a company manager may
 * call it. "board" admits every signed-in person, so the caller must be the kyoube CLI, proven by
 * the rules token in the body (ruling R18), or a person who is a company owner or admin by a fresh
 * read of the core's members (ruling R13). Answers null when the caller may go on, and otherwise the
 * 403 to send back.
 */
export async function requireCliOrAdmin(input: Pick<PluginApiRequestInput, "actor" | "body" | "companyId">, deps: CliOrAdminDeps): Promise<PluginApiResponse | null> {
  if (await deps.tokenMatches((input.body as { rulesToken?: unknown } | null | undefined)?.rulesToken)) return null;
  const userId = input.actor.userId ?? input.actor.actorId;
  if (input.actor.actorType !== "user" || !userId || !isManagerRole(await deps.freshRole(input.companyId, userId))) {
    return { status: 403, body: { error: CLI_OR_ADMIN_FORBIDDEN_MESSAGE, code: "forbidden" } };
  }
  return null;
}
