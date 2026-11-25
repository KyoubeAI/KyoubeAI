import type pg from "pg";
import { withPg } from "../pg.js";
import type { SnapshotUser } from "@kyoube/license";

/**
 * The core database, for the two things licensing needs that no API gives:
 * every user (the admin API stops at 50) and deleting one (the core has no
 * route for it). Only `kyoube` uses this, never a plugin.
 */
export interface CoreUsersDb {
  /** Whether the core's migrations have created the tables and columns `listUsers` reads. Optional: a database without it is taken as ready. */
  ready?(): Promise<boolean>;
  listUsers(): Promise<SnapshotUser[]>;
  deleteUser(id: string): Promise<boolean>;
  close(): Promise<void>;
}

export const LIST_USERS_SQL =
  'SELECT u.id, u.email, u.name, u.created_at, EXISTS (SELECT 1 FROM instance_user_roles r WHERE r.user_id = u.id AND r.role = \'instance_admin\') AS is_instance_admin FROM "user" u ORDER BY u.created_at, u.id';

/** Both tables and every column `LIST_USERS_SQL` reads; a fresh database has none of them until the core's migrations have run. */
export const READY_SQL =
  "SELECT to_regclass('\"user\"') IS NOT NULL AND to_regclass('instance_user_roles') IS NOT NULL AND " +
  "(SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND " +
  "((table_name = 'user' AND column_name IN ('id', 'email', 'name', 'created_at')) OR (table_name = 'instance_user_roles' AND column_name IN ('user_id', 'role')))) = 6 AS ready";

export function coreDatabaseUrl(env: NodeJS.ProcessEnv): string {
  const url = env.DATABASE_URL?.trim();
  if (!url) throw new Error("DATABASE_URL is not set: run this inside the app container (docker compose exec app kyoube ...)");
  return url;
}

/**
 * Each call opens its own one-connection pool through `withPg` and ends it, so a stalled database
 * fails the call after the timeouts instead of holding the command; `close` has nothing left to do.
 */
export function openCoreUsersDb(url: string, open?: (options: pg.PoolConfig) => pg.Pool): CoreUsersDb {
  return {
    ready: () =>
      withPg(url, async (pool) => (await pool.query<{ ready: boolean }>(READY_SQL)).rows[0]?.ready === true, open),
    listUsers: () =>
      withPg(url, async (pool) => {
        const { rows } = await pool.query<{ id: string; email: string; name: string; created_at: Date | string; is_instance_admin: boolean }>(LIST_USERS_SQL);
        return rows.map((row) => ({ id: row.id, email: row.email, name: row.name, createdAt: new Date(row.created_at).toISOString(), isInstanceAdmin: row.is_instance_admin }));
      }, open),
    deleteUser: (id) =>
      withPg(url, async (pool) => {
        const result = await pool.query('DELETE FROM "user" WHERE id = $1', [id]);
        return (result.rowCount ?? 0) > 0;
      }, open),
    close: async () => {},
  };
}
