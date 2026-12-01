import { RoleResolver as KitRoleResolver } from "@kyoube/plugin-kit/worker";
import { FilesError } from "./errors.js";

export type { AccessMemberRow, AccessMembersLike } from "@kyoube/plugin-kit/worker";

/**
 * The caller's company role: the kit's reader, cached for 30 s per company, with the Files
 * plugin's own refusal. A read takes the cached answer, a write asks the host again (`fresh`), so
 * a demoted or removed member can browse for at most 30 more seconds and cannot change a file at
 * all once the change lands.
 */
export class RoleResolver extends KitRoleResolver {
  async assertAllowed(companyId: string, userId: string, allowedRoles: string[], what: string, opts: { fresh?: boolean } = {}): Promise<string> {
    const role = await this.resolveRole(companyId, userId, opts);
    if (!role || !allowedRoles.includes(role)) {
      throw new FilesError("forbidden", `${what} is limited to company roles ${allowedRoles.join(", ")}`);
    }
    return role;
  }
}
