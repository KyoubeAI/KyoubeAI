import { RoleResolver as KitRoleResolver } from "@kyoube/plugin-kit/worker";
import { DataError } from "./data/errors.js";

export type { AccessMemberRow, AccessMembersLike } from "@kyoube/plugin-kit/worker";

/**
 * The caller's company role: the kit's reader (30 s cache per company). Ruling P4-R13: schema
 * changes, grant and settings changes, and an app's publish/rollback/archive take `resolveFresh`,
 * so a demotion or removal cannot be outrun by up to 30 seconds of cached membership. Reads and
 * row writes stay on `resolveRole`: they run far more often, and the same staleness there costs at
 * most one stale read or write.
 */
export class RoleResolver extends KitRoleResolver {
  async assertAllowed(companyId: string, userId: string, allowedRoles: string[]): Promise<string> {
    const role = await this.resolveRole(companyId, userId);
    if (!role || !allowedRoles.includes(role)) {
      throw new DataError("forbidden", `this operation is limited to company roles ${allowedRoles.join(", ")}`);
    }
    return role;
  }
}
