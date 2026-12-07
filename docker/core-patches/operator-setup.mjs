/**
 * The permission lists the operator-setup core patches (patches.mjs, "Operators do not set up
 * agents") share, and the one-time cleanup one of them calls. The patches build their replacements
 * from the lists with JSON.stringify, and the tests check them against the spec
 * (docs/superpowers/specs/2026-12-07-operator-agent-setup-design.md). The image ships this file as
 * /opt/kyoube/core-patches/operator-setup.mjs, where the patched core imports it at start.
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

/** The name the one-time cleanup records in the core's database once it has run. */
export const ONCE_NAME = "operator-agent-setup-1.21";

/** What a permission key looks like; each of the six is checked before it is written into the delete. */
const KEY_SHAPE = /^[a-z_]+:[a-z_-]+$/;

/**
 * Leaves every person who is an operator in a company (any role but owner, admin or viewer, as the
 * core's normalizeHumanRole has them, so a legacy `member`, no role or an unknown role too) only the
 * operator role's six permissions (OPERATOR_KEYS, whatever their scope), whatever the membership's
 * status, once per database: the same rule as a role change to operator (operator-role-change-grants).
 * So the eight agent-setup permissions go, and so do joins:approve and users:manage_permissions kept
 * by an owner or admin the core made an operator before the update (a role change kept every grant),
 * and any other exception an owner gave an operator before it. The patched core
 * (operator-setup-cleanup) calls it at every start, first thing in its compatibility backfill, with
 * its drizzle database and drizzle's `sql`.
 *
 * In one transaction, its notices kept quiet: create the record table if missing, claim ONCE_NAME in
 * it, and only if the claim is new, delete the grants. The record lives in the core's database,
 * written with the deletion, so a rollback to the pre-update backup restores both, and a later start
 * skips the deletion: a permission an owner gives an operator after the first start stays. Every
 * value is a constant, so the statements carry no parameters. A failure is thrown: the transaction
 * rolls back and the core does not start.
 */
export async function removeOperatorAgentSetupOnce({ db, sql }) {
  const keep = OPERATOR_KEYS.map((key) => {
    if (!KEY_SHAPE.test(key)) throw new Error(`[kyoube] operators: unexpected permission key ${JSON.stringify(key)}`);
    return `'${key}'`;
  }).join(", ");
  const counts = await db.transaction(async (tx) => {
    // The core's database client prints every notice (postgres-js's default), and CREATE TABLE IF NOT
    // EXISTS sends one for a table that exists, at every later start. LOCAL: until this transaction ends.
    await tx.execute(sql.raw("SET LOCAL client_min_messages = warning"));
    await tx.execute(sql.raw("CREATE TABLE IF NOT EXISTS kyoube_once (name text PRIMARY KEY, done_at timestamptz NOT NULL DEFAULT now())"));
    const claimed = await tx.execute(sql.raw(`INSERT INTO kyoube_once (name) VALUES ('${ONCE_NAME}') ON CONFLICT (name) DO NOTHING RETURNING name`));
    if (claimed.length === 0) return { ran: false, rows: 0, people: 0, companies: 0 };
    const removed = await tx.execute(
      sql.raw(
        "DELETE FROM principal_permission_grants g USING company_memberships m " +
          `WHERE g.principal_type = 'user' AND g.permission_key NOT IN (${keep}) ` +
          "AND m.company_id = g.company_id AND m.principal_type = 'user' AND m.principal_id = g.principal_id " +
          "AND coalesce(m.membership_role, '') NOT IN ('owner', 'admin', 'viewer') " +
          "RETURNING g.company_id, g.principal_id",
      ),
    );
    return {
      ran: true,
      rows: removed.length,
      people: new Set(removed.map((row) => row.principal_id)).size,
      companies: new Set(removed.map((row) => row.company_id)).size,
    };
  });
  // Logged once the transaction has committed, so the line never reports a deletion that was rolled back.
  if (counts.ran) console.info(`[kyoube] operators: removed ${counts.rows} permissions outside the operator role from ${counts.people} people in ${counts.companies} companies (once)`);
  return counts;
}
