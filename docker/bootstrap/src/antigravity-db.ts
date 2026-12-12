import type pg from "pg";
import { withPg } from "./pg.js";
import { RETIRED_ADAPTER_TYPE, type MoveAgent } from "./antigravity-move.js";

/**
 * Terminated agents still on KyoubeAI's retired `antigravity_local`, for the Antigravity move
 * (antigravity-move.ts). The core's `GET /api/companies/:id/agents` leaves terminated agents out
 * (core services/agents.js:18-20) and takes no option to include them, so this reads the core
 * database, as licensing does (license/core-db.ts). It only reads, and only the ids, the company, the
 * name and the three keys the move maps (`model`, `dangerouslySkipPermissions`, `yolo`), never the
 * agent's env or anything else of its configuration. The move itself still goes through the core's
 * `PATCH /api/agents/:id`, which takes a terminated agent's new adapter. Only `kyoube` uses this.
 */

export interface TerminatedAntigravityAgent extends MoveAgent {
  companyId: string;
}

export const TERMINATED_ANTIGRAVITY_SQL =
  "SELECT id, company_id, name, adapter_config -> 'model' AS model, adapter_config -> 'dangerouslySkipPermissions' AS dangerously_skip_permissions, adapter_config -> 'yolo' AS yolo " +
  "FROM agents WHERE adapter_type = 'antigravity_local' AND status = 'terminated' ORDER BY company_id, created_at, id";

interface Row {
  id: unknown;
  company_id: unknown;
  name: unknown;
  model: unknown;
  dangerously_skip_permissions: unknown;
  yolo: unknown;
}

/** Every company's terminated agents on the retired adapter; throws when the database cannot be read or a row is not that shape. */
export async function readTerminatedAntigravityAgents(url: string, open?: (options: pg.PoolConfig) => pg.Pool): Promise<TerminatedAntigravityAgent[]> {
  return withPg(url, async (pool) => {
    const { rows } = await pool.query<Row>(TERMINATED_ANTIGRAVITY_SQL);
    return rows.map((row) => {
      if (typeof row.id !== "string" || row.id.length === 0 || typeof row.company_id !== "string" || row.company_id.length === 0) {
        throw new Error("the core database returned an unreadable terminated agent (no id or company)");
      }
      const adapterConfig: Record<string, unknown> = {};
      if (row.model !== null && row.model !== undefined) adapterConfig.model = row.model;
      if (row.dangerously_skip_permissions !== null && row.dangerously_skip_permissions !== undefined) adapterConfig.dangerouslySkipPermissions = row.dangerously_skip_permissions;
      if (row.yolo !== null && row.yolo !== undefined) adapterConfig.yolo = row.yolo;
      return {
        companyId: row.company_id,
        id: row.id,
        name: typeof row.name === "string" ? row.name : "",
        status: "terminated",
        adapterType: RETIRED_ADAPTER_TYPE,
        adapterConfig,
      };
    });
  }, open);
}
