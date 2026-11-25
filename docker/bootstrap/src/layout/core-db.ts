import type pg from "pg";
import { withPg } from "../pg.js";

/**
 * The core database, for the one thing no API gives: putting another person on the Classic layout.
 * The core's own route (`PUT /api/companies/:id/workspace-preferences/me`) changes only the
 * signed-in person's own row, so a board key cannot use it for anyone else.
 *
 * The layout is read from `user_workspace_preferences.classic_workspace_enabled` of core 2026.1117
 * (server/dist/services/workspace-preferences.js: `coordinatorWorkspaceEnabled: !(row?.classicWorkspaceEnabled ?? false)`),
 * one row per user (unique on `user_id`), and no row means Coordinator. The core's own writer sets
 * `coordinator_workspace_enabled` to the opposite value in the same statement, so this does too.
 */
export interface LayoutTx {
  /** Whether the core has created the tables and the column this pass needs. */
  ready(): Promise<boolean>;
  listUserIds(): Promise<string[]>;
  /**
   * Puts these people on Classic when they are not already: a person with no row gets one, a person
   * whose row says Coordinator gets that one value changed. A row already on Classic is not touched.
   * Returns the people whose row was written.
   */
  setClassic(userIds: string[]): Promise<string[]>;
}

export interface LayoutDb {
  /** Runs `fn` in one transaction, serialised with every other pass of this kind; rolled back when `fn` throws. */
  transaction<T>(fn: (tx: LayoutTx) => Promise<T>): Promise<T>;
}

/** Any constant: two passes (two processes, or two containers on one database) take turns on it. */
export const LAYOUT_LOCK_KEY = 724_301_117;

export const READY_SQL =
  "SELECT to_regclass('\"user\"') IS NOT NULL AND to_regclass('user_workspace_preferences') IS NOT NULL AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'user_workspace_preferences' AND column_name = 'classic_workspace_enabled' ) AS ready";

export const LIST_USER_IDS_SQL = 'SELECT id FROM "user" ORDER BY created_at, id';

/** Only the two layout columns and `updated_at` are ever written; a row already on Classic is left exactly as it is. */
export const SET_CLASSIC_SQL =
  "INSERT INTO user_workspace_preferences (user_id, coordinator_workspace_enabled, classic_workspace_enabled) " +
  "SELECT id, false, true FROM unnest($1::text[]) AS t(id) " +
  "ON CONFLICT (user_id) DO UPDATE SET classic_workspace_enabled = true, coordinator_workspace_enabled = false, updated_at = now() " +
  "WHERE user_workspace_preferences.classic_workspace_enabled = false " +
  "RETURNING user_id";

export function openLayoutDb(url: string, open?: (options: pg.PoolConfig) => pg.Pool): LayoutDb {
  return {
    transaction: (fn) =>
      withPg(
        url,
        async (pool) => {
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            try {
              await client.query("SELECT pg_advisory_xact_lock($1)", [LAYOUT_LOCK_KEY]);
              const result = await fn({
                ready: async () => (await client.query<{ ready: boolean }>(READY_SQL)).rows[0]?.ready === true,
                listUserIds: async () => (await client.query<{ id: string }>(LIST_USER_IDS_SQL)).rows.map((row) => row.id),
                setClassic: async (ids) => (ids.length === 0 ? [] : (await client.query<{ user_id: string }>(SET_CLASSIC_SQL, [ids])).rows.map((row) => row.user_id)),
              });
              await client.query("COMMIT");
              return result;
            } catch (error) {
              await client.query("ROLLBACK").catch(() => {});
              throw error;
            }
          } finally {
            client.release();
          }
        },
        open,
      ),
  };
}
