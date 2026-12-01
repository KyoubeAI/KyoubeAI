// The worker entry: what a plugin's worker (and the `kyoube` CLI) bundles from the kit. Each module
// imports only Node's built-ins and SDK types, so whatever reaches it, a plugin's manifest included,
// gains no package that loads from node_modules. The package is `sideEffects: false`: a bundle keeps
// only the helpers it uses.
export { createSerialized, mapLimit, type Serialized } from "./async.js";
export { isBuiltInAgent, isUnscoped } from "./agents.js";
export { CLI_OR_ADMIN_FORBIDDEN_MESSAGE, requireCliOrAdmin, type CliOrAdminDeps } from "./cli-or-admin.js";
export { DEFAULT_KYOUBE_CONFIG_PATH, readKyoubeConfig, type KyoubeConfig } from "./config.js";
export { sha256Hex } from "./hash.js";
export { paramReaders, SCOPE_MISMATCH_MESSAGE, type ParamReaderOptions, type ParamReaders } from "./params.js";
export { isManagerRole, RoleResolver, type AccessMemberRow, type AccessMembersLike } from "./roles.js";
export { RULES_TOKEN_PATH, rulesTokenMatches } from "./rules-token.js";
export { isPlainAbsolutePath, refusedRootReason, withoutTrailingSlash } from "./workspace-roots.js";
export { isPlainObject, UUID_RE } from "../shared/values.js";
