/**
 * The permission lists the operator-setup core patches (patches.mjs, "Operators do not set up
 * agents") share. Constants only: the patches build their replacements from them with JSON.stringify,
 * and the tests check them against the spec (docs/superpowers/specs/2026-12-07-operator-agent-setup-design.md).
 */

/** What setting up an agent takes, in the core's order of naming them: held by owners and admins only. */
export const AGENT_SETUP_KEYS = Object.freeze([
  "agents:create",
  "agents:configure",
  "skills:create",
  "environments:manage",
  "tools:admin",
  "tools:manage_connections",
  "tools:manage_profiles",
  "tools:manage_runtime",
]);

/** What an operator keeps, in the order the core lists them (services/company-member-roles.js). */
export const OPERATOR_KEYS = Object.freeze([
  "users:invite",
  "tasks:assign",
  "tools:use",
  "tools:view_audit",
  "audit:view_agent_actions",
  "commentary:view",
]);
