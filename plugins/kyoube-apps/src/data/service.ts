import { sharedSqlParsePool } from "./sql-parse-pool.js";
import type { Pool, PoolClient } from "pg";
import { SqlReader, type CallerKind } from "../db/sql-reader.js";
import type { AiCellsView, AiColumnHooks, AiRowWrite, CellCounts, ReviewEntry } from "./ai-hooks.js";
import { ensureCompany, schemaNameFor, type CompanyScope } from "../db/company-scope.js";
import type { DataIndexBuilds } from "../db/data-indexes.js";
import type { GuardAgentAction, GuardContext, GuardedAction } from "../decisions/guardrail.js";
// Pure functions only, so this runtime import makes no cycle with DecisionService.
import { isBulkTarget, rowTargetParams } from "../decisions/guardrail.js";
import { withMeta, type AuditEntry } from "./audit.js";
import { DataError } from "./errors.js";
import { highestLevel, isManagerRole, isViewerRole, type GroupLevel } from "../groups/levels.js";
import { isAiColumn } from "./field-kinds.js";
import type { QuerySpec } from "./filter.js";
import { getAgentLevel, getCompanySettings, listAgentGrants, setAgentGrant, setCompanySettings, type AgentGrant, type CompanySettings } from "./grants.js";
import { assertLevel, roleToLevel, type AccessLevel, type DataActor, type Operation } from "./permissions.js";
import { RecordsService, type AiSourceRow, type Row, type RowTarget } from "./records-service.js";
import { SchemaService, type CreateTableInput, type TableInfo, type UpdateFieldPatch } from "./schema-service.js";

/**
 * Ruling P4-R21: the app a row mutation was made *through*, recorded in the audit row's details.
 *
 * It is a parameter and never derived from the actor: a running app's data calls go to this
 * service under the *viewer's own* actor (that is what keeps an app from widening what its
 * viewer may do), so "who changed this" and "what they changed it through" are two different
 * facts and the second cannot be inferred from the first. Only a trusted internal caller —
 * `AppService.runtimeData`, from the published version it just resolved — ever passes it; it is
 * never taken from a request body, a tool call's parameters, or an app's own message.
 */
export interface ViaApp {
  app: string;
  version: number;
}

export interface MutationEvent {
  companyId: string;
  actor: DataActor;
  operation: string;
  table: string | null;
  /**
   * What the event is about, when that is not a table: the app's id for an app lifecycle change.
   * A data mutation names no entity of its own and leaves this unset — the plugin's summariser
   * then files the event under its table, as it always has.
   */
  entityId?: string | null;
  summary: string;
}

export interface DataServiceDeps {
  pool: Pool;
  /**
   * The caller's company role. `fresh` (ruling P4-R13) asks for a lookup that ignores any cache:
   * it is true for schema changes and for grant/settings changes, false for reads and row writes.
   */
  resolveUserRole: (companyId: string, userId: string, fresh: boolean) => Promise<string | null>;
  /**
   * The data levels of the groups a person is in (docs/groups.md). Absent, groups play no part.
   * Group levels are read on every call, like agent grants, so a change takes effect at once.
   */
  groupLevels?: (companyId: string, userId: string) => Promise<GroupLevel[]>;
  onMutation?: (event: MutationEvent) => Promise<void>;
  onMutationError?: (error: unknown, event: MutationEvent) => void;
  /**
   * The operator's log, for what read-only SQL's third layer refuses (a statement the validator
   * accepted and Postgres's analysis did not bear out, a tree it cannot read, a Postgres version it
   * does not know): one line per kind, never a statement. Absent, such lines go to stderr.
   */
  log?: (message: string, meta?: Record<string, unknown>) => void;
  /** Where an AI column's add hands its table's index build (SchemaService.indexBuilds); absent, the service makes its own. */
  indexBuilds?: DataIndexBuilds;
}

const TRASH_RETENTION_MS = 30 * 86_400_000;

/**
 * The trusted system actor for plugin-internal jobs (`purgeTrash`, the AI-column fill job).
 * `{ kind: "system" }` must only ever be constructed this way, from inside
 * this plugin's own trusted code — never from a request body, a tool call's
 * parameters, model output, or any other external input. See the invariant
 * documented on `levelFor` below.
 */
export function systemActor(): DataActor {
  return { kind: "system", id: null, runId: null };
}

/**
 * Behaviour other modules add after construction (docs/decisions.md). `DecisionService` depends
 * on this service, so the AI-column code cannot be a constructor dependency; plugin.ts attaches
 * it once everything exists. Absent hooks mean the feature is unavailable, never "anything goes".
 */
export interface DataServiceHooks {
  aiColumns?: AiColumnHooks;
  /** The guardrail on risky agent actions (milestone 4). Throws to hold the call; returns to let it go ahead. */
  guardAgentAction?: GuardAgentAction;
}

function declaresAiColumn(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null) return false;
  const options = (raw as { options?: unknown }).options;
  return typeof options === "object" && options !== null && (options as { decision?: unknown }).decision !== undefined;
}

export class DataService {
  private hooks: DataServiceHooks = {};
  private readonly schema: SchemaService;
  private readonly records: RecordsService;
  private readonly pool: Pool;
  private readonly resolveUserRole: DataServiceDeps["resolveUserRole"];
  private readonly groupLevels: DataServiceDeps["groupLevels"];
  private readonly onMutation: DataServiceDeps["onMutation"];
  private readonly onMutationError: DataServiceDeps["onMutationError"];

  constructor(deps: DataServiceDeps) {
    this.pool = deps.pool;
    this.resolveUserRole = deps.resolveUserRole;
    this.groupLevels = deps.groupLevels;
    this.onMutation = deps.onMutation;
    this.onMutationError = deps.onMutationError;
    this.schema = new SchemaService(deps.pool, deps.indexBuilds);
    // The thread sql_select's statements are parsed in is the process's one; it logs through the first service that has a log.
    sharedSqlParsePool(deps.log);
    this.records = new RecordsService(deps.pool, this.schema, new SqlReader(deps.pool, { connectionString: (deps.pool as { options?: { connectionString?: string } }).options?.connectionString, log: deps.log }));
  }

  /**
   * Provisions (or returns the cached) schema/role for `companyId`. This
   * provisions only and grants nothing: it performs no level check on any
   * actor, and the `CompanyScope` it returns carries no authorization by
   * itself. It is public only because the plugin's `setup_company` wiring
   * needs to provision a company ahead of any actor-scoped call. Reading or
   * writing company data must go through the actor-checked methods below
   * (which call `authorize`/`authorizeAdmin`), never by taking this scope
   * and driving `SchemaService`/`RecordsService` directly.
   */
  scope(companyId: string): Promise<CompanyScope> {
    return ensureCompany(this.pool, companyId);
  }

  attach(hooks: Partial<DataServiceHooks>): void {
    this.hooks = { ...this.hooks, ...hooks };
  }

  /** Creating or changing an AI column needs schema access (checked first) and the AI columns use on. */
  private async requireAiColumns(companyId: string): Promise<AiColumnHooks> {
    const hook = this.hooks.aiColumns;
    if (!hook) throw new DataError("disabled", "AI columns are not available in this worker");
    await hook.assertEnabled(companyId);
    return hook;
  }

  /**
   * Invariant: `actor.kind === "system"` grants unconditional "schema"
   * access below, before `id` (or anything else about the actor) is even
   * looked at. A `DataActor` with `kind: "system"` must therefore only ever
   * be constructed inside this plugin via `systemActor()` above — never
   * from a request body, a tool call's parameters, model output, or any
   * other external input. Every boundary that builds a `DataActor` from
   * outside this plugin (API routes, tool handlers, UI actions) must narrow
   * the actor's `kind` to "user" | "agent" before it reaches this method or
   * any other `DataService` method.
   */
  async levelFor(companyId: string, actor: DataActor, opts: { fresh?: boolean } = {}): Promise<AccessLevel> {
    // Ruling P4-R17: resolving a level provisions nothing. Grants and settings live in
    // kyoube_meta, which the login role reads without a company schema existing (an absent row
    // reads as "none"), and company roles come from the host — so anyone at all could otherwise
    // make this create a schema and a Postgres role for any uuid they cared to name. The id is
    // still validated here, before it reaches any query: schemaNameFor throws for a non-uuid.
    schemaNameFor(companyId);
    if (actor.kind === "system") return "schema";
    if (!actor.id) return "none";
    // Agent grants are read from kyoube_meta on every call, so they are never stale.
    if (actor.kind === "user") {
      const userId = actor.id;
      return this.userLevel(companyId, userId, opts.fresh === true, () => this.groupLevels!(companyId, userId));
    }
    return getAgentLevel(this.pool, companyId, actor.id);
  }

  /**
   * Only for the Data access people table, which shows each person's level beside the groups it
   * comes from: the level `levelFor` gives each of these people, with their group levels found in
   * `groups` (the company's groups as `GroupService.list` has just read them for that table) rather
   * than read again person by person. It authorises nothing: no check calls it, and `levelFor`,
   * which every check calls, reads group levels itself and takes none from its caller.
   */
  async peopleLevels(companyId: string, userIds: readonly string[], groups: ReadonlyArray<{ members: readonly string[]; dataLevel: GroupLevel | null }>): Promise<Map<string, AccessLevel>> {
    schemaNameFor(companyId);
    return new Map(await Promise.all(userIds.map(async (userId) => [userId, userId
      ? await this.userLevel(companyId, userId, false, async () => groups.flatMap((group) => (group.dataLevel && group.members.includes(userId) ? [group.dataLevel] : [])))
      : "none"] as const)));
  }

  /** A person's level from their company role and, for an operator, their groups' data levels. */
  private async userLevel(companyId: string, userId: string, fresh: boolean, groupLevels: () => Promise<GroupLevel[]>): Promise<AccessLevel> {
    const role = await this.resolveUserRole(companyId, userId, fresh);
    const base = roleToLevel(role);
    // Someone outside the company gets nothing, and owners and admins are never restricted by a group.
    // A viewer stays at `read` whatever their groups say: the core refuses a viewer's every write
    // before it reaches this plugin (ruling R19), so a group can lower an operator but never raise a viewer.
    if (base === "none" || isManagerRole(role) || isViewerRole(role) || !this.groupLevels) return base;
    const levels = await groupLevels();
    return levels.length > 0 ? highestLevel(levels) : base;
  }

  async myAccess(companyId: string, actor: DataActor): Promise<{ level: AccessLevel; actorKind: string; hint: string }> {
    const level = await this.levelFor(companyId, actor);
    const hint = level === "schema"
      ? "You can read, write, and change the schema."
      : `You have ${level} access. To get more, ask a company admin to raise your level under Company Settings → Data access.`;
    return { level, actorKind: actor.kind, hint };
  }

  // ---- schema -----------------------------------------------------------

  async listTables(companyId: string, actor: DataActor): Promise<TableInfo[]> {
    const scope = await this.authorize(companyId, actor, "read", "list tables");
    return this.schema.listTables(scope);
  }

  async describeTable(companyId: string, actor: DataActor, table: string): Promise<TableInfo & { aiColumns?: Record<string, CellCounts> }> {
    const scope = await this.authorize(companyId, actor, "read", "describe a table");
    const info = await this.schema.getTable(scope, table);
    const hook = this.hooks.aiColumns;
    if (!hook || !info.fields.some((field) => field.options.decision)) return info;
    return { ...info, aiColumns: await hook.counts(companyId, info) };
  }

  async createTable(companyId: string, actor: DataActor, input: CreateTableInput): Promise<TableInfo> {
    const scope = await this.authorize(companyId, actor, "schema", "create a table");
    const ai = input.fields.some(declaresAiColumn) ? await this.requireAiColumns(companyId) : null;
    const table = await this.schema.createTable(scope, input, { kind: actor.kind, id: actor.id },
      (created) => this.entry(companyId, actor, "create_table", created.name, { fields: created.fields }));
    await this.notify(companyId, actor, "create_table", table.name, `created table ${table.name}`);
    ai?.changed(companyId);
    return table;
  }

  async addField(companyId: string, actor: DataActor, table: string, field: unknown): Promise<TableInfo> {
    const scope = await this.authorize(companyId, actor, "schema", "add a field");
    const ai = declaresAiColumn(field) ? await this.requireAiColumns(companyId) : null;
    const info = await this.schema.addField(scope, table, field,
      (name) => this.entry(companyId, actor, "add_field", name, { field }));
    await this.notify(companyId, actor, "add_field", info.name, `added a field to ${info.name}`);
    ai?.changed(companyId);
    return info;
  }

  async updateField(companyId: string, actor: DataActor, table: string, field: string, patch: UpdateFieldPatch): Promise<TableInfo> {
    const scope = await this.authorize(companyId, actor, "schema", "update a field");
    const ai = patch.decision !== undefined ? await this.requireAiColumns(companyId) : null;
    const info = await this.schema.updateField(scope, table, field, patch,
      (name) => this.entry(companyId, actor, "update_field", name, { field, patch }));
    await this.notify(companyId, actor, "update_field", info.name, `updated field ${field} on ${info.name}`);
    ai?.changed(companyId);
    return info;
  }

  async removeField(companyId: string, actor: DataActor, table: string, field: string, guard?: GuardContext): Promise<TableInfo> {
    const scope = await this.authorize(companyId, actor, "schema", "remove a field");
    const hard = (await getCompanySettings(this.pool, companyId)).hardDelete;
    const info = await this.schema.removeField(scope, table, field, hard,
      (name) => this.entry(companyId, actor, "remove_field", name, { field, hard }),
      (tableId) => this.guarded(companyId, actor, { operation: "remove_field", table, field, params: { table, field } }, guard, async () => tableId));
    await this.notify(companyId, actor, "remove_field", info.name, `removed field ${field} from ${info.name}`);
    return info;
  }

  async dropTable(companyId: string, actor: DataActor, table: string, guard?: GuardContext): Promise<{ ok: true }> {
    const scope = await this.authorize(companyId, actor, "schema", "drop a table");
    const hard = (await getCompanySettings(this.pool, companyId)).hardDelete;
    await this.schema.dropTable(scope, table, hard,
      (name) => this.entry(companyId, actor, "drop_table", name, { hard }),
      (tableId) => this.guarded(companyId, actor, { operation: "drop_table", table, params: { table }, countRows: () => this.records.count(scope, table) }, guard,
        async () => tableId));
    await this.notify(companyId, actor, "drop_table", table, `dropped table ${table}${hard ? "" : " (recoverable for 30 days)"}`);
    return { ok: true };
  }

  async renameTable(companyId: string, actor: DataActor, table: string, newName: string, guard?: GuardContext): Promise<TableInfo> {
    const scope = await this.authorize(companyId, actor, "schema", "rename a table");
    const info = await this.schema.renameTable(scope, table, newName,
      (name) => this.entry(companyId, actor, "rename_table", name, { from: table }),
      (tableId) => this.guarded(companyId, actor, { operation: "rename_table", table, newName, params: { table, newName } }, guard,
        async () => tableId));
    await this.notify(companyId, actor, "rename_table", info.name, `renamed table ${table} to ${info.name}`);
    return info;
  }

  async createIndex(companyId: string, actor: DataActor, table: string, fields: string[], unique: boolean): Promise<{ name: string }> {
    const scope = await this.authorize(companyId, actor, "schema", "create an index");
    const result = await this.schema.createIndex(scope, table, fields, unique,
      (name) => this.entry(companyId, actor, "create_index", name, { fields, unique }));
    await this.notify(companyId, actor, "create_index", table, `created index ${result.name}`);
    return result;
  }

  // ---- records ----------------------------------------------------------

  // `via` (ruling P4-R21) marks a row mutation an app made on its viewer's behalf. Only the
  // three methods an app's runtime can reach take it; nothing else in the runtime writes rows.
  async insert(companyId: string, actor: DataActor, table: string, rows: unknown[], via?: ViaApp): Promise<Row[]> {
    const scope = await this.authorize(companyId, actor, "write", "insert rows");
    const inserted = await this.records.insert(scope, table, rows, { kind: actor.kind, id: actor.id },
      (created) => this.entry(companyId, actor, "insert", table, { count: created.length, ids: created.map((row) => row.id) }, via));
    await this.notify(companyId, actor, "insert", table, `inserted ${inserted.length} row(s) into ${table}`);
    await this.afterRowWrite(companyId, actor, scope, table, inserted, null, new Map(), via);
    return inserted;
  }

  async update(companyId: string, actor: DataActor, table: string, target: RowTarget, patch: Row, via?: ViaApp, guard?: GuardContext): Promise<{ affected: number; rows: Row[] }> {
    const scope = await this.authorize(companyId, actor, "write", "update rows");
    if (isBulkTarget(target) && this.guardsAgent(actor)) {
      const rows = await this.records.checkWrite(scope, table, target, patch);
      await this.guarded(companyId, actor, {
        operation: "update", table, params: { ...rowTargetParams(table, target), patch },
        countRows: async () => rows,
      }, guard, () => this.schema.tableId(scope, table));
    }
    // With AI columns attached, the write also hands back the AI values it replaced (only when the
    // patch sets one), which is what tells an edit from a save that wrote a value back.
    const { previous, ...result } = await this.records.update(scope, table, target, patch,
      (done) => this.entry(companyId, actor, "update", table, { affected: done.affected, fields: Object.keys(patch) }, via),
      this.hooks.aiColumns ? { previousOf: isAiColumn } : {});
    await this.notify(companyId, actor, "update", table, `updated ${result.affected} row(s) in ${table}`);
    if (previous) await this.afterRowWrite(companyId, actor, scope, table, result.rows, Object.keys(patch), previous, via);
    return result;
  }

  async delete(companyId: string, actor: DataActor, table: string, target: RowTarget, via?: ViaApp, guard?: GuardContext): Promise<{ affected: number }> {
    const scope = await this.authorize(companyId, actor, "write", "delete rows");
    if (isBulkTarget(target) && this.guardsAgent(actor)) {
      const rows = await this.records.checkWrite(scope, table, target);
      await this.guarded(companyId, actor, {
        operation: "delete", table, params: rowTargetParams(table, target),
        countRows: async () => rows,
      }, guard, () => this.schema.tableId(scope, table));
    }
    const result = await this.records.delete(scope, table, target,
      (done) => this.entry(companyId, actor, "delete", table, { affected: done.affected }, via));
    await this.notify(companyId, actor, "delete", table, `deleted ${result.affected} row(s) from ${table}`);
    return result;
  }

  async get(companyId: string, actor: DataActor, table: string, id: string): Promise<Row | null> {
    const scope = await this.authorize(companyId, actor, "read", "read a row");
    return this.records.get(scope, table, id);
  }

  /** `get` for several rows at once, under the same check (RecordsService.getMany). */
  async getMany(companyId: string, actor: DataActor, table: string, ids: string[]): Promise<Map<string, Row>> {
    const scope = await this.authorize(companyId, actor, "read", "read a row");
    return this.records.getMany(scope, table, ids);
  }

  async query(companyId: string, actor: DataActor, table: string, spec: QuerySpec): Promise<{ rows: Row[]; limit: number; offset: number }> {
    const scope = await this.authorize(companyId, actor, "read", "query rows");
    return this.records.query(scope, table, spec);
  }

  async count(companyId: string, actor: DataActor, table: string, where?: unknown): Promise<number> {
    const scope = await this.authorize(companyId, actor, "read", "count rows");
    return this.records.count(scope, table, where);
  }

  /** `opts.caller`: who is waiting for the answer, an agent's tool call or the host (RecordsService.sqlSelect). */
  async sqlSelect(companyId: string, actor: DataActor, sql: string, params: unknown[] = [], opts: { caller?: CallerKind } = {}): Promise<{ columns: string[]; rows: Row[]; truncated: boolean }> {
    const scope = await this.authorize(companyId, actor, "read", "run SQL");
    return this.records.sqlSelect(scope, sql, params, opts);
  }

  // ---- AI columns (docs/decisions.md) ----------------------------------------

  /** Rows waiting for a person on an AI column: ids and suggestions only, never row values. */
  async listReview(companyId: string, actor: DataActor, table: string, opts: { field?: string | null; limit?: number; offset?: number }): Promise<{ rows: ReviewEntry[] }> {
    const scope = await this.authorize(companyId, actor, "read", "list AI cells to review");
    const info = await this.schema.getTable(scope, table);
    const hook = this.hooks.aiColumns;
    if (!hook) return { rows: [] };
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 200);
    const offset = Math.max(Math.trunc(opts.offset ?? 0), 0);
    return { rows: await hook.listReview(companyId, info, opts.field ?? null, limit, offset) };
  }

  async refillAiColumn(companyId: string, actor: DataActor, table: string, field: string): Promise<{ ok: true }> {
    const scope = await this.authorize(companyId, actor, "schema", "refill an AI column");
    const hook = await this.requireAiColumns(companyId);
    const info = await this.schema.getTable(scope, table);
    await hook.refill(companyId, info, field);
    await this.notify(companyId, actor, "refill_ai_column", info.name, `asked for a refill of AI column ${field} on ${info.name}`);
    return { ok: true };
  }

  /** The Data page's view of the AI cells on the rows it shows (at most 200 ids). */
  async aiCells(companyId: string, actor: DataActor, table: string, rowIds: string[]): Promise<AiCellsView> {
    const scope = await this.authorize(companyId, actor, "read", "read AI cells");
    const info = await this.schema.getTable(scope, table);
    const hook = this.hooks.aiColumns;
    const ids = rowIds.filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)).slice(0, 200);
    if (!hook) return { provider: null, counts: {}, cells: {} };
    return hook.cells(companyId, info, ids);
  }

  // ---- administration ---------------------------------------------------

  async listAgentGrants(companyId: string, actor: DataActor): Promise<AgentGrant[]> {
    await this.authorizeAdmin(companyId, actor);
    return listAgentGrants(this.pool, companyId);
  }

  async setAgentGrant(companyId: string, actor: DataActor, agentId: string, level: AccessLevel): Promise<AgentGrant> {
    await this.authorizeAdmin(companyId, actor);
    if (!agentId) throw new DataError("invalid", "agentId is required");
    const grant = await withMeta(
      this.pool,
      (client) => setAgentGrant(client, companyId, agentId, level, actor.id),
      () => this.entry(companyId, actor, "set_agent_grant", null, { agentId, level }),
    );
    await this.notify(companyId, actor, "set_agent_grant", null, `set agent ${agentId} data access to ${level}`);
    return grant;
  }

  async getSettings(companyId: string, actor: DataActor): Promise<CompanySettings> {
    await this.authorizeAdmin(companyId, actor);
    return getCompanySettings(this.pool, companyId);
  }

  async setSettings(companyId: string, actor: DataActor, patch: Partial<CompanySettings>): Promise<CompanySettings> {
    await this.authorizeAdmin(companyId, actor);
    const settings = await withMeta(
      this.pool,
      (client) => setCompanySettings(client, companyId, patch),
      (saved) => this.entry(companyId, actor, "set_settings", null, { ...saved }),
    );
    await this.notify(companyId, actor, "set_settings", null, `updated data settings`);
    return settings;
  }

  /**
   * The Data-access admin gate, for company settings another module keeps beside Kyoube's own
   * (typed decisions, docs/decisions.md). Same rule as grants and settings: a person with schema
   * access, checked fresh.
   */
  async assertAdmin(companyId: string, actor: DataActor): Promise<void> {
    await this.authorizeAdmin(companyId, actor);
  }

  async purgeTrash(companyId: string): Promise<{ droppedTables: string[]; droppedColumns: string[] }> {
    const scope = await this.scope(companyId);
    const actor = systemActor();
    const result = await this.schema.purgeTrash(scope, TRASH_RETENTION_MS, Date.now(),
      (purged) => (purged.droppedTables.length + purged.droppedColumns.length > 0 ? this.entry(companyId, actor, "purge_trash", null, purged) : null));
    if (result.droppedTables.length + result.droppedColumns.length > 0) {
      await this.notify(companyId, actor, "purge_trash", null, `purged ${result.droppedTables.length} table(s) and ${result.droppedColumns.length} column(s)`);
    }
    return result;
  }

  // ---- the AI-column fill job (plugin-internal) -------------------------------
  // These take no actor: like `purgeTrash` they run only from this plugin's own trusted code (the
  // fill job in src/decisions/columns.ts), never from a request, a tool call or an app.

  async scanForAi(companyId: string, table: string, columns: string[], after: { at: string; id: string } | null, limit: number): Promise<AiSourceRow[]> {
    return this.records.scanForAi(await this.scope(companyId), table, columns, after, limit);
  }

  async rowsForAi(companyId: string, table: string, ids: string[], columns: string[]): Promise<AiSourceRow[]> {
    return this.records.rowsForAi(await this.scope(companyId), table, ids, columns);
  }

  async existingRowIds(companyId: string, table: string, ids: string[]): Promise<string[]> {
    return this.records.existingIds(await this.scope(companyId), table, ids);
  }

  /**
   * One batch of AI answers: one audit row, no activity line of its own (the decisions summary
   * is that batch's one line), and — being the fill job's own write — never an edit. A row
   * written since the job read it (`at`) is skipped; `inMeta` hears which rows were written.
   */
  async writeAiValues(
    companyId: string,
    table: string,
    field: string,
    values: Array<{ id: string; value: string | boolean | null; at: string }>,
    opts: { via: string; inMeta?: (client: PoolClient, written: string[]) => Promise<void> },
  ): Promise<{ affected: number }> {
    const actor = systemActor();
    return this.records.setColumnValues(await this.scope(companyId), table, field, values, {
      audit: (done) => this.entry(companyId, actor, "ai_fill", table, { field, affected: done.affected, via: opts.via }),
      inMeta: opts.inMeta,
    });
  }

  // ---- internals --------------------------------------------------------

  /**
   * Ruling P4-R13: a schema change takes a *fresh* role lookup — those are the operations a
   * just-removed or just-demoted admin could do the most damage with, and they are rare enough
   * that one extra membership read each costs nothing. Reads and row writes keep the 30 s cache.
   */
  private async authorize(companyId: string, actor: DataActor, op: Operation, what: string): Promise<CompanyScope> {
    // Ruling P4-R17: the level decides first, and only an allowed caller gets as far as
    // provisioning the company's schema and role.
    assertLevel(await this.levelFor(companyId, actor, { fresh: op === "schema" }), op, what);
    return this.scope(companyId);
  }

  /**
   * Grants and settings decide who may do anything at all here, so they are always fresh
   * (P4-R13) — and, like `authorize`, they provision only once the caller is allowed (P4-R17).
   * The company row has to exist before either table can reference it.
   */
  private async authorizeAdmin(companyId: string, actor: DataActor): Promise<void> {
    if (actor.kind !== "user" || !actor.id) throw new DataError("forbidden", "only company admins manage data access");
    // By role, not by level: a group can give someone schema access to tables, never the right to
    // decide who else gets access (docs/groups.md).
    assertLevel(roleToLevel(await this.resolveUserRole(companyId, actor.id, true)), "schema", "managing data access");
    await this.scope(companyId);
  }

  /**
   * Ruling P4-R12: the audit row for one mutation. It is never written here — it is handed to
   * the service method, which passes it into the *same* transaction as the change (see
   * `withCompany`'s `audit` option), so a change is never committed unrecorded and a record
   * never outlives a rolled-back change.
   */
  private entry(companyId: string, actor: DataActor, operation: string, table: string | null, details: Record<string, unknown>, via?: ViaApp): AuditEntry {
    // Only the two known fields are copied, so a caller's object cannot widen what a details
    // blob carries; the row still names the viewer as the actor (ruling P4-R21).
    const withVia = via ? { ...details, via: { app: via.app, version: via.version } } : details;
    return { companyId, actor, operation, table, details: withVia };
  }

  /**
   * AI-cell bookkeeping after a row write by anyone but the fill job (spec §4, "Edits and
   * outcomes"). It runs after the write committed, like the activity summariser, so a failure here
   * is reported, never thrown: the caller's write already happened.
   */
  private async afterRowWrite(companyId: string, actor: DataActor, scope: CompanyScope, table: string, rows: Row[], patchKeys: string[] | null, previous: Map<string, Row>, via?: ViaApp): Promise<void> {
    const hook = this.hooks.aiColumns;
    if (!hook || rows.length === 0) return;
    try {
      const info = await this.schema.getTable(scope, table);
      const fields = patchKeys ?? info.fields.map((field) => field.name);
      if (!info.fields.some((field) => isAiColumn(field) && fields.includes(field.name))) return;
      const event: AiRowWrite = { companyId, actor, table: info, rows, previous, fields, via: via ?? null };
      await hook.rowsWritten(event);
    } catch (error) {
      this.onMutationError?.(error, { companyId, actor, operation: "ai_cells", table, summary: "AI column bookkeeping failed" });
    }
  }

  /**
   * The guardrail (docs/decisions.md): agents only, after authorisation and before the change, so a
   * call the agent may not make anyway never costs a check. `target` first confirms the table (and
   * field) the call names exists, so a missing one fails with the same not_found it gets with the
   * guardrail off, before any check or card. It returns the table's own id, which goes into the
   * fingerprint: a person's "Allow once" is for the table they were shown, never one made later under
   * the same name. A throw stops the change; nothing has been written by then. A schema change runs
   * it inside the index builds' gate, after the gate has let the change through
   * (SchemaService.changing), so a person's "Allow once" is never spent on a change the gate refuses.
   * There SchemaService has just read the table again and confirmed the field, and hands over the id
   * of the table its change will act on; the change refuses, on its own transaction, if another
   * table has taken the name since (SchemaService.lockedTable).
   */
  private async guarded(companyId: string, actor: DataActor, action: Omit<GuardedAction, "companyId" | "actor" | "guard">, guard: GuardContext | undefined, target: () => Promise<string>): Promise<void> {
    const check = this.hooks.guardAgentAction;
    if (!this.guardsAgent(actor) || !check) return;
    const tableId = await target();
    await check({ ...action, params: { ...action.params, tableId }, companyId, actor, guard });
  }

  /**
   * True when `guarded` would hand this actor's call to the guardrail. A bulk row change is then
   * checked first against everything the write itself refuses (a bad patch, too many ids, more
   * rows than one call may touch): such a call gets the refusal it gets with the guardrail off and
   * never becomes a card. The row count that check returns is the one the guardrail asks about.
   */
  private guardsAgent(actor: DataActor): boolean {
    return actor.kind === "agent" && this.hooks.guardAgentAction !== undefined;
  }

  /**
   * The activity-log summariser, after the mutation and its audit row have committed. A
   * subscriber's failure must never surface as a failed write (the caller could retry and
   * duplicate it), so it is caught here and handed to onMutationError instead of being rethrown.
   */
  private async notify(companyId: string, actor: DataActor, operation: string, table: string | null, summary: string): Promise<void> {
    if (!this.onMutation) return;
    const event: MutationEvent = { companyId, actor, operation, table, summary };
    try {
      await this.onMutation(event);
    } catch (error) {
      if (this.onMutationError) this.onMutationError(error, event);
    }
  }
}
