import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_SETUP_KEYS, ONCE_NAME, OPERATOR_KEYS, removeOperatorAgentSetupOnce } from "../operator-setup.mjs";

// The one-time cleanup (operator-setup.mjs, removeOperatorAgentSetupOnce, called by the
// operator-setup-cleanup patch at the start of the core's compatibility backfill) against a real
// Postgres: each test gets a scratch database holding the two core tables the cleanup reads, shaped as
// core 2026.1117.0 has them, and the core's drizzle database stood in for by one connection. Needs
// KYOUBE_TEST_DATABASE_URL, a superuser connection (CI sets it; locally scripts/dev-db.sh prints one);
// skipped without it.
const ADMIN_URL = process.env.KYOUBE_TEST_DATABASE_URL;

const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const FOURTEEN = [...AGENT_SETUP_KEYS, ...OPERATOR_KEYS];
// The core's admin and owner defaults (services/company-member-roles.js), each holding seven of the eight.
const ADMIN = ["agents:create", "agents:configure", "skills:create", "environments:manage", "users:invite", "tasks:assign", "tools:manage_connections", "tools:manage_runtime", "tools:use", "tools:admin", "commentary:view", "joins:approve"];
const OWNER = [...ADMIN, "users:manage_permissions"];
// A viewer's default, and an exception an owner gave.
const VIEWER = ["commentary:view", "agents:configure"];

/** People treated as operators: the role, a legacy `member` or no role, in any status. */
const OPERATORS = [
  { principalId: "u-operator", role: "operator", status: "active" },
  { principalId: "u-member", role: "member", status: "active" },
  { principalId: "u-null", role: null, status: "active" },
  { principalId: "u-suspended", role: "operator", status: "suspended" },
  { principalId: "u-pending", role: "operator", status: "pending" },
];
/** Everyone else: owners, admins, viewers and an agent, whose grants the cleanup leaves alone. */
const OTHERS = [
  { principalId: "u-owner", role: "owner", status: "active", grants: OWNER },
  { principalId: "u-admin", role: "admin", status: "active", grants: ADMIN },
  { principalId: "u-viewer", role: "viewer", status: "active", grants: VIEWER },
  { principalType: "agent", principalId: "a-builder", role: "member", status: "active", grants: ["agents:create"] },
];

const LOG = "[kyoube] operators: removed 88 agent-setup permissions from 6 people in 2 companies (once)";
const sql = { raw: (text) => text };

/** The core's drizzle database as the cleanup uses it, on one connection: a transaction, and execute answering the rows. */
function coreDb(client) {
  return {
    async transaction(operation) {
      await client.query("BEGIN");
      try {
        const result = await operation({ execute: (query) => client.query(query).then((answer) => answer.rows) });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    },
  };
}

describe.skipIf(!ADMIN_URL)("the one-time cleanup in a real Postgres", () => {
  let client;
  let dropDatabase;
  let info;

  beforeEach(async () => {
    // A scratch database per test, dropped afterwards, as plugins/kyoube-apps/tests/integration/setup.ts makes them.
    const name = `kyoube_it_ops_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    dropDatabase = async () => {
      await client.end();
      const cleanup = new pg.Client({ connectionString: ADMIN_URL });
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await cleanup.end();
    };
    await client.query(`
      CREATE TABLE company_memberships (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id uuid NOT NULL,
        principal_type text NOT NULL,
        principal_id text NOT NULL,
        status text NOT NULL DEFAULT 'active',
        membership_role text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX company_memberships_company_principal_unique_idx ON company_memberships (company_id, principal_type, principal_id);
      CREATE TABLE principal_permission_grants (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id uuid NOT NULL,
        principal_type text NOT NULL,
        principal_id text NOT NULL,
        permission_key text NOT NULL,
        scope jsonb,
        granted_by_user_id text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX principal_permission_grants_unique_idx ON principal_permission_grants (company_id, principal_type, principal_id, permission_key);
    `);
    // Both companies hold everyone; u-mixed is an operator in the first company and an admin in the second.
    const members = [C1, C2].flatMap((companyId) => [
      ...OPERATORS.map((person) => ({ ...person, companyId, grants: FOURTEEN })),
      ...OTHERS.map((person) => ({ ...person, companyId })),
    ]);
    members.push({ companyId: C1, principalId: "u-mixed", role: "operator", status: "active", grants: FOURTEEN });
    members.push({ companyId: C2, principalId: "u-mixed", role: "admin", status: "active", grants: ADMIN });
    for (const { companyId, principalType = "user", principalId, role, status, grants } of members) {
      await client.query("INSERT INTO company_memberships (company_id, principal_type, principal_id, status, membership_role) VALUES ($1, $2, $3, $4, $5)", [companyId, principalType, principalId, status, role]);
      for (const key of grants) {
        await client.query("INSERT INTO principal_permission_grants (company_id, principal_type, principal_id, permission_key) VALUES ($1, $2, $3, $4)", [companyId, principalType, principalId, key]);
      }
    }
    info = vi.spyOn(console, "info").mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await dropDatabase();
  });

  const start = () => removeOperatorAgentSetupOnce({ db: coreDb(client), sql });
  const keysOf = async (companyId, principalId, principalType = "user") =>
    (await client.query("SELECT permission_key FROM principal_permission_grants WHERE company_id = $1 AND principal_type = $2 AND principal_id = $3 ORDER BY permission_key", [companyId, principalType, principalId])).rows.map((row) => row.permission_key);
  const allGrants = async (where = "TRUE") =>
    (await client.query(`SELECT * FROM principal_permission_grants WHERE ${where} ORDER BY company_id, principal_type, principal_id, permission_key`)).rows;
  const NOT_OPERATORS = "NOT (principal_type = 'user' AND (principal_id IN ('u-operator', 'u-member', 'u-null', 'u-suspended', 'u-pending') OR (principal_id = 'u-mixed' AND company_id = '" + C1 + "')))";

  it("the first start takes the eight from operators of every status and legacy role, in both companies", async () => {
    expect(await start()).toEqual({ ran: true, rows: 88, people: 6, companies: 2 });
    for (const companyId of [C1, C2]) {
      for (const { principalId } of OPERATORS) expect(await keysOf(companyId, principalId), `${principalId} in ${companyId}`).toEqual([...OPERATOR_KEYS].sort());
    }
    expect(await keysOf(C1, "u-mixed")).toEqual([...OPERATOR_KEYS].sort());
    expect(info.mock.calls).toEqual([[LOG]]);
  });

  it("owners, admins, viewers and agents are untouched", async () => {
    const before = await allGrants(NOT_OPERATORS);
    expect(before).toHaveLength(2 * (OWNER.length + ADMIN.length + VIEWER.length + 1) + ADMIN.length);
    await start();
    expect(await allGrants(NOT_OPERATORS)).toEqual(before);
    expect(await keysOf(C2, "u-mixed")).toEqual([...ADMIN].sort());
    expect(await keysOf(C1, "a-builder", "agent")).toEqual(["agents:create"]);
  });

  it("the second start removes nothing and logs nothing", async () => {
    await start();
    const after = await allGrants();
    // The core's database client prints every notice the server sends (postgres-js's default), so a
    // notice here would be a line in the log at every start.
    const notices = [];
    client.on("notice", (notice) => notices.push(notice.message));
    expect(await start()).toEqual({ ran: false, rows: 0, people: 0, companies: 0 });
    expect(await allGrants()).toEqual(after);
    expect(info.mock.calls).toEqual([[LOG]]);
    expect(notices).toEqual([]);
  });

  it("an exception given after the first start survives the next start", async () => {
    await start();
    await client.query("INSERT INTO principal_permission_grants (company_id, principal_type, principal_id, permission_key, granted_by_user_id) VALUES ($1, 'user', 'u-operator', 'agents:create', 'u-owner')", [C1]);
    expect(await start()).toEqual({ ran: false, rows: 0, people: 0, companies: 0 });
    expect(await keysOf(C1, "u-operator")).toEqual(["agents:create", ...OPERATOR_KEYS].sort());
    expect(await keysOf(C2, "u-operator")).toEqual([...OPERATOR_KEYS].sort());
  });

  it("the record is in the core's database", async () => {
    await start();
    const { rows } = await client.query("SELECT name, done_at FROM kyoube_once");
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe(ONCE_NAME);
    expect(rows[0].done_at).toBeInstanceOf(Date);
  });

  it("a failure leaves nothing half done, and the next start does the whole cleanup", async () => {
    const before = await allGrants();
    // The delete names g.permission_key; without that column it fails after the record table and the claim.
    await client.query("ALTER TABLE principal_permission_grants RENAME COLUMN permission_key TO permission_key_away");
    await expect(start()).rejects.toThrow(/permission_key/);
    expect((await client.query("SELECT to_regclass('kyoube_once') AS record")).rows[0].record).toBeNull();
    await client.query("ALTER TABLE principal_permission_grants RENAME COLUMN permission_key_away TO permission_key");
    expect(await allGrants()).toEqual(before);
    expect(info).not.toHaveBeenCalled();
    expect(await start()).toEqual({ ran: true, rows: 88, people: 6, companies: 2 });
    expect((await client.query("SELECT name FROM kyoube_once")).rows).toEqual([{ name: ONCE_NAME }]);
  });
});
