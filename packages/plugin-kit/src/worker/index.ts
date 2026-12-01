// The worker entry: what a plugin's worker (and the `kyoube` CLI) bundles from the kit. Each module
// imports only Node's built-ins and SDK types, so whatever reaches it, a plugin's manifest included,
// gains no package that loads from node_modules. The package is `sideEffects: false`: a bundle keeps
// only the helpers it uses.
export { isBuiltInAgent, isUnscoped } from "./agents.js";
export { CLI_OR_ADMIN_FORBIDDEN_MESSAGE, requireCliOrAdmin, type CliOrAdminDeps } from "./cli-or-admin.js";
export { isManagerRole, RoleResolver, type AccessMemberRow, type AccessMembersLike } from "./roles.js";
export { RULES_TOKEN_PATH, rulesTokenMatches } from "./rules-token.js";
