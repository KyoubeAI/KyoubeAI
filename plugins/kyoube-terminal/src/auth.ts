import { RoleResolver as KitRoleResolver } from "@kyoube/plugin-kit/worker";
import { TerminalError } from "./errors.js";

export type { AccessMemberRow, AccessMembersLike } from "@kyoube/plugin-kit/worker";

/**
 * The kit's company-role reader (30 s cache, `resolveFresh`, `invalidate`), with the terminal's
 * own refusal.
 */
export class RoleResolver extends KitRoleResolver {
  /**
   * Ruling P4-R36, extending P4-R13: `fresh` reads the caller's role straight from the host,
   * ignoring the cache window (and refreshing it for later readers). `terminal.open` takes this
   * path, because opening a terminal is full instance access — the operation a just-removed or
   * just-demoted admin could do the most damage with, and the one a stale cache must not be able
   * to grant. Everything else keeps the cached read: those actions are bound to a session the
   * caller already opened, and the same staleness there costs at most 30 seconds of an existing
   * session.
   */
  async assertAllowed(companyId: string, userId: string, allowedRoles: string[], opts: { fresh?: boolean } = {}): Promise<string> {
    const role = opts.fresh ? await this.resolveFresh(companyId, userId) : await this.resolveRole(companyId, userId);
    if (!role || !allowedRoles.includes(role)) {
      throw new TerminalError("forbidden", `the terminal is limited to company roles ${allowedRoles.join(", ")}`);
    }
    return role;
  }
}
