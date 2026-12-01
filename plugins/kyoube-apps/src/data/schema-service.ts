import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withCompany, type CompanyScope, type ScopedClient } from "../db/company-scope.js";
import { DataIndexBusy, dataIndexBuilds, dataIndexName, dataIndexStatement, type DataIndexBuilds, type DataIndexTarget } from "../db/data-indexes.js";
import type { AuditPlan } from "./audit.js";
import { DataError, mapPgError } from "./errors.js";
import { aiColumnChoices, choicesConstraint, choicesConstraintName, columnDefinition, isAiColumn, normalizeAiColumn, normalizeChoices, normalizeFieldSpec, type FieldSpec } from "./field-kinds.js";
import type { FieldTypeMap } from "./filter.js";
import { assertIdentifier, quoteIdent, SYSTEM_COLUMNS } from "./identifiers.js";

export interface FieldInfo extends FieldSpec {
  position: number;
}

export interface TableInfo {
  name: string;
  displayName: string;
  description: string | null;
  fields: FieldInfo[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateTableInput {
  name: string;
  displayName?: string;
  description?: string | null;
  fields: unknown[];
}

export interface UpdateFieldPatch {
  displayName?: string;
  description?: string | null;
  required?: boolean;
  choices?: string[];
  decision?: unknown;
}

interface TableRow { id: string; name: string; display_name: string; description: string | null; created_at: Date; updated_at: Date }
interface FieldRow { name: string; display_name: string; description: string | null; kind: FieldSpec["kind"]; required: boolean; options: FieldSpec["options"]; position: number }

/** Spec §4: an AI column reads live, non-relation, non-AI fields of its own table; decisions never chain. */
function assertAiSources(column: FieldSpec, fields: FieldSpec[], tableName: string): void {
  const decision = column.options.decision;
  if (!decision) return;
  for (const source of decision.sourceFields) {
    const field = fields.find((candidate) => candidate.name === source);
    if (!field) throw new DataError("invalid", `AI column "${column.name}" reads "${source}", which is not a field of "${tableName}"`);
    if (field.kind === "relation") throw new DataError("invalid", `AI column "${column.name}" cannot read relation field "${source}"`);
    if (isAiColumn(field)) throw new DataError("invalid", `AI column "${column.name}" cannot read AI column "${source}"; decisions never chain`);
  }
}

/** A table as callers see it, from its row and its field rows in position order. */
function toTableInfo(row: TableRow, fields: FieldRow[]): TableInfo {
  return {
    name: row.name,
    displayName: row.display_name,
    description: row.description,
    fields: fields.map((field) => ({ name: field.name, displayName: field.display_name, description: field.description, kind: field.kind, required: field.required, options: field.options ?? {}, position: field.position })),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function sameChoices(a: string[] | undefined, b: string[] | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

const SYSTEM_DDL = '"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "created_at" timestamptz NOT NULL DEFAULT now(), "updated_at" timestamptz NOT NULL DEFAULT now(), "created_by_kind" text, "created_by_id" text';

function titleCase(name: string): string {
  return name.split("_").filter(Boolean).map((part) => part[0]!.toUpperCase() + part.slice(1)).join(" ");
}

function trashName(name: string, now: number): string {
  // Budget the truncation around the stamp instead of slicing the whole string:
  // slicing `_trash_<name>_<stamp>` to 63 chars after concatenation can eat into
  // (or entirely remove) the trailing stamp for a long enough name, which makes
  // trashStamp() below parse garbage or find no digits at all.
  const stamp = String(Math.floor(now / 1000));
  const budget = 63 - "_trash_".length - "_".length - stamp.length;
  return `_trash_${name.slice(0, budget)}_${stamp}`;
}

function sqlState(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
}

/** True for the Postgres errors a trashName() collision (truncated-name reuse within the same second) can raise. */
function isDuplicateNameError(error: unknown): boolean {
  const code = sqlState(error);
  return code === "42P07" /* duplicate_table */ || code === "42701" /* duplicate_column */;
}

/** A change decided on one table, whose name another table has taken since (SchemaService.sameTable). */
function replaced(name: string): DataError {
  return new DataError("conflict", `table "${name}" was replaced by another table of that name while this change waited; look at it again before changing it`);
}

/** The field `removeField` takes off, or the refusal it gives: missing, or read by an AI column. */
function removable(info: TableInfo, name: string): FieldInfo {
  const removed = info.fields.find((field) => field.name === name);
  if (!removed) throw new DataError("not_found", `field "${name}" not found on "${info.name}"`);
  const fed = info.fields.find((field) => field.options.decision?.sourceFields.includes(name));
  if (fed) throw new DataError("invalid", `field "${name}" feeds AI column "${fed.name}"; remove that column or change its sources first`);
  return removed;
}

type Queryable = Pool | PoolClient;

export class SchemaService {
  /**
   * Where an AI column's add hands the build of its table's `(updated_at, id)` index once the add
   * has committed (see addField). The plugin gives every service one set, with its logger; on its
   * own a service makes a set of its own, which logs nothing.
   */
  readonly indexBuilds: DataIndexBuilds;

  constructor(private readonly pool: Pool, indexBuilds?: DataIndexBuilds) {
    this.indexBuilds = indexBuilds ?? dataIndexBuilds(pool, { info: () => {}, warn: () => {} });
  }

  /**
   * Runs `fn` as `withCompany`, mapping any raw Postgres error it throws (by
   * SQLSTATE) to a `DataError` so callers never see a driver error escape the
   * `DataError` contract. This is a fallback net behind the explicit pre-checks
   * each method already does (e.g. duplicate-name lookups) for races/gaps those
   * checks don't cover — an error this file already threw as a `DataError`
   * (whose `code` is never a 5-character SQLSTATE) maps to null and passes through
   * unchanged.
   *
   * `audit` (ruling P4-R12) is the caller's audit row for this change, written on the same
   * transaction from what the scoped work returns — so a failure to record the change also
   * rolls the change back.
   */
  private async run<T>(scope: CompanyScope, fn: (scoped: ScopedClient) => Promise<T>, audit?: AuditPlan<T>): Promise<T> {
    try {
      return await withCompany(this.pool, scope, fn, { audit });
    } catch (error) {
      throw mapPgError(error) ?? error;
    }
  }

  /**
   * Runs a change to these tables' definitions once no build of their indexes is running in this
   * process (`DataIndexGate`), so the change never waits in the database behind a concurrent build's
   * lock, with the table's readers queued behind it, and the two never deadlock. A relation's target
   * table is named too: its foreign key locks it. A build still running at the gate's bound (15 s)
   * refuses the change, which then has taken no lock and changed nothing.
   *
   * `before` runs once the gate has let the change through, inside it, just before the change: the
   * guardrail's check of an agent's call (DataService.guarded). A person's "Allow once" is spent
   * there, so it is spent only on a change that is then made, never on one the gate refuses, and no
   * build of the table can start between the two. The methods that pass one read their table again
   * first (sameTable), so the check is never made on a table that has lost its name while the change
   * waited at the gate, and hand it the id of the table the change will act on.
   *
   * The tables were read before the wait, and the change acts on them by name; so `change` starts by
   * reading them again on its own transaction (lockedTable, sameTargets) and refuses when another
   * table has taken a name meanwhile. That refusal comes after `before`: only a table replaced while
   * the guardrail's check itself ran meets it, and an allowance that check spent was for the table
   * that lost the name, which the guardrail would refuse to the new one anyway (its fingerprint
   * carries the table's id).
   */
  private async changing<T>(tables: ReadonlyArray<{ id: string; name: string }>, change: () => Promise<T>, before?: () => Promise<void>): Promise<T> {
    try {
      return await this.indexBuilds.gate.change(tables.map((table) => table.id), async () => {
        await before?.();
        return change();
      });
    } catch (error) {
      if (!(error instanceof DataIndexBusy)) throw error;
      const name = (tables.find((table) => table.id === error.tableId) ?? tables[0])!.name;
      throw new DataError("conflict", `an index of table "${name}" is still being built; try the change again in a minute`);
    }
  }

  fieldTypeMap(table: TableInfo): FieldTypeMap {
    const map: FieldTypeMap = {};
    for (const column of SYSTEM_COLUMNS) map[column] = "system";
    for (const field of table.fields) map[field.name] = field.kind;
    return map;
  }

  /** The company's active tables, then the fields of all of them in one read, whatever their number. */
  async listTables(scope: CompanyScope): Promise<TableInfo[]> {
    const rows = await this.pool.query<TableRow>(
      "SELECT id, name, display_name, description, created_at, updated_at FROM kyoube_meta.tables WHERE company_id = $1 AND status = 'active' ORDER BY name",
      [scope.companyId],
    );
    if (rows.rows.length === 0) return [];
    const fields = await this.pool.query<FieldRow & { table_id: string }>(
      "SELECT table_id, name, display_name, description, kind, required, options, position FROM kyoube_meta.fields WHERE table_id = ANY($1::uuid[]) ORDER BY position, name",
      [rows.rows.map((row) => row.id)],
    );
    const byTable = new Map<string, FieldRow[]>();
    for (const field of fields.rows) {
      const list = byTable.get(field.table_id);
      if (list) list.push(field);
      else byTable.set(field.table_id, [field]);
    }
    return rows.rows.map((row) => toTableInfo(row, byTable.get(row.id) ?? []));
  }

  /**
   * The company's active table names, without hydrating their fields. Read with the pool (the
   * login role): a company role cannot see `kyoube_meta` at all. Ruling P2-R28 uses this as the
   * allowlist for `sql_select`, so a trashed table stops being referenceable in SQL.
   */
  async listTableNames(scope: CompanyScope): Promise<string[]> {
    const rows = await this.pool.query<{ name: string }>(
      "SELECT name FROM kyoube_meta.tables WHERE company_id = $1 AND status = 'active' ORDER BY name",
      [scope.companyId],
    );
    return rows.rows.map((row) => row.name);
  }

  /**
   * The company's active tables and each one's columns as Postgres itself has them: in physical
   * order, without dropped columns (a trashed field's renamed column is still one). sql_select's
   * validator accepts `t.name` only when `name` is among them (sql-columns.ts), and these are the
   * columns Postgres resolves `t.name` against before it tries a function. Read with the pool, in
   * one query: a company role cannot see `kyoube_meta`.
   */
  async listTableColumns(scope: CompanyScope): Promise<Map<string, string[]>> {
    const rows = await this.pool.query<{ name: string; column: string | null }>(
      `SELECT t.name, a.attname::text AS column
         FROM kyoube_meta.tables t
         LEFT JOIN pg_catalog.pg_class c
           ON c.relname = t.name AND c.relkind = 'r'
          AND c.relnamespace = (SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = $2)
         LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE t.company_id = $1 AND t.status = 'active'
        ORDER BY t.name, a.attnum`,
      [scope.companyId, scope.schema],
    );
    const tables = new Map<string, string[]>();
    for (const row of rows.rows) {
      const columns = tables.get(row.name) ?? [];
      if (row.column !== null) columns.push(row.column);
      tables.set(row.name, columns);
    }
    return tables;
  }

  async getTable(scope: CompanyScope, name: string): Promise<TableInfo> {
    const row = await this.tableRow(scope, assertIdentifier(name, "table name"));
    return this.hydrate(row);
  }

  async createTable(scope: CompanyScope, input: CreateTableInput, createdBy: { kind: string; id: string | null }, audit?: AuditPlan<{ name: string; fields: string[] }>): Promise<TableInfo> {
    const name = assertIdentifier(input.name, "table name");
    const fields = (input.fields ?? []).map(normalizeFieldSpec);
    const seen = new Set<string>();
    for (const field of fields) {
      if (seen.has(field.name)) throw new DataError("conflict", `duplicate field "${field.name}"`);
      seen.add(field.name);
    }
    for (const field of fields) assertAiSources(field, fields, name);
    const existing = await this.pool.query("SELECT 1 FROM kyoube_meta.tables WHERE company_id = $1 AND name = $2 AND status = 'active'", [scope.companyId, name]);
    if (existing.rowCount) throw new DataError("conflict", `table "${name}" already exists`);
    const targets: TableRow[] = [];
    for (const field of fields) {
      if (field.kind === "relation") targets.push(await this.tableRow(scope, field.options.relationTable!));
    }
    const gated = new Set(targets.map((target) => target.id));
    const definitions = [SYSTEM_DDL, ...fields.map((field) => columnDefinition(field, name))].join(", ");
    // Made here rather than by the column default, so the plugin's indexes (named after it) are
    // made with the table, in the same transaction, by the role that owns it.
    const tableId = randomUUID();
    await this.changing(targets, () => this.run(scope, async ({ client, asOwner, asCompany }) => {
      if (targets.length > 0) {
        await asOwner();
        await this.sameTargets(client, scope, fields, gated, "required");
        await asCompany();
      }
      await client.query(`CREATE TABLE ${quoteIdent(name)} (${definitions})`);
      await client.query(dataIndexStatement(tableId, name, "created_at"));
      if (fields.some(isAiColumn)) await client.query(dataIndexStatement(tableId, name, "updated_at_id"));
      await asOwner();
      await client.query(
        "INSERT INTO kyoube_meta.tables (id, company_id, name, display_name, description, created_by_kind, created_by_id) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [tableId, scope.companyId, name, input.displayName?.trim() || titleCase(name), input.description ?? null, createdBy.kind, createdBy.id],
      );
      await this.insertFieldRows(client, tableId, fields, 0);
      return { name, fields: fields.map((field) => field.name) };
    }, audit));
    return this.getTable(scope, name);
  }

  async addField(scope: CompanyScope, table: string, rawField: unknown, audit?: AuditPlan<string>): Promise<TableInfo> {
    const info = await this.getTable(scope, table);
    const field = normalizeFieldSpec(rawField);
    const fits = (fields: FieldSpec[]) => {
      if (fields.some((existing) => existing.name === field.name)) throw new DataError("conflict", `field "${field.name}" already exists on "${info.name}"`);
      assertAiSources(field, fields, info.name);
    };
    fits(info.fields);
    const target = field.kind === "relation" ? await this.tableRow(scope, field.options.relationTable!) : null;
    const row = await this.tableRow(scope, info.name);
    const gated = new Set([row.id, ...(target ? [target.id] : [])]);
    let build: DataIndexTarget | null = null;
    await this.changing(target ? [row, target] : [row], () => this.run(scope, async (scoped) => {
      const { client, asOwner } = scoped;
      await this.lockedTable(scoped, scope, row, "ACCESS EXCLUSIVE", async (current) => {
        fits(current.fields);
        await this.sameTargets(client, scope, [field], gated, "required");
      });
      await client.query(`ALTER TABLE ${quoteIdent(info.name)} ADD COLUMN ${columnDefinition(field, info.name)}`);
      // The fill job reads an AI column's table in (updated_at, id) order (RecordsService.scanForAi).
      // Not built here, under ALTER TABLE's lock, which every reader and writer of the table would
      // wait behind for as long as the build took (623 ms at 2M rows); built concurrently once the
      // add commits, unless the table has it already (an AI column added after another).
      if (isAiColumn(field)) {
        const index = dataIndexName(row.id, "updated_at_id");
        const found = await client.query<{ table_oid: string; valid: boolean | null }>(
          "SELECT to_regclass($1)::oid::text AS table_oid, (SELECT i.indisvalid FROM pg_index i WHERE i.indexrelid = to_regclass($2)) AS valid",
          [`${quoteIdent(scope.schema)}.${quoteIdent(info.name)}`, `${quoteIdent(scope.schema)}.${quoteIdent(index)}`],
        );
        const table = found.rows[0];
        if (table?.valid !== true) {
          build = { companyId: scope.companyId, schema: scope.schema, role: scope.role, tableId: row.id, table: info.name, tableOid: table?.table_oid ?? null, kind: "updated_at_id", index };
        }
      }
      await asOwner();
      // The next position must come from the actual max in kyoube_meta.fields, not
      // info.fields.length: a prior soft/hard removal can leave gaps (or the two
      // can simply diverge), and reusing a freed position would collide there.
      const next = await client.query<{ next: number }>("SELECT COALESCE(MAX(position), -1) + 1 AS next FROM kyoube_meta.fields WHERE table_id = $1", [row.id]);
      await this.insertFieldRows(client, row.id, [field], next.rows[0]!.next);
      await client.query("UPDATE kyoube_meta.tables SET updated_at = now() WHERE id = $1", [row.id]);
      return info.name;
    }, audit));
    if (build) this.indexBuilds.build(build);
    return this.getTable(scope, info.name);
  }

  async updateField(scope: CompanyScope, table: string, fieldName: string, patch: UpdateFieldPatch, audit?: AuditPlan<string>): Promise<TableInfo> {
    const info = await this.getTable(scope, table);
    const name = assertIdentifier(fieldName, "field name");
    const current = info.fields.find((field) => field.name === name);
    if (!current) throw new DataError("not_found", `field "${name}" not found on "${info.name}"`);
    if (isAiColumn(current)) {
      if (patch.choices) throw new DataError("invalid", `the choices of AI column "${name}" come from its question; change its question instead`);
      if (patch.required) throw new DataError("invalid", `AI column "${name}" cannot be required: a cell waiting for review is empty`);
    } else if (patch.decision !== undefined) {
      throw new DataError("invalid", `only an AI column has a question; add a new AI column instead of changing "${name}"`);
    }
    let options = patch.choices ? { ...current.options, choices: normalizeChoices(patch.choices) } : current.options;
    if (patch.decision !== undefined) {
      const decision = normalizeAiColumn(name, current.kind, false, undefined, patch.decision);
      const choices = aiColumnChoices(decision.question);
      options = { ...current.options, decision, ...(choices ? { choices } : {}) };
    }
    const next: FieldSpec = {
      ...current,
      displayName: patch.displayName?.trim() || current.displayName,
      description: patch.description !== undefined ? patch.description : current.description,
      required: patch.required ?? current.required,
      options,
    };
    if (patch.choices && current.kind !== "select" && current.kind !== "multi_select") throw new DataError("invalid", `field "${name}" has no choices`);
    if (patch.decision !== undefined) assertAiSources(next, info.fields.filter((field) => field.name !== name), info.name);
    const choicesChanged = !sameChoices(current.options.choices, next.options.choices);
    const row = await this.tableRow(scope, info.name);
    // Only a change of the column's constraints touches the table itself.
    const altered = (patch.required !== undefined && patch.required !== current.required) || (choicesChanged && next.options.choices !== undefined);
    await this.changing(altered ? [row] : [], () => this.run(scope, async (scoped) => {
      const { client, asOwner } = scoped;
      // Only an altering change waits at the gate; the field must still be there, and an AI column's
      // new sources still fields of the table. A change of the field's words alone takes no lock and
      // never waits, as before.
      if (altered) {
        await this.lockedTable(scoped, scope, row, "ACCESS EXCLUSIVE", (now) => {
          if (!now.fields.some((field) => field.name === name)) throw new DataError("not_found", `field "${name}" not found on "${info.name}"`);
          if (patch.decision !== undefined) assertAiSources(next, now.fields.filter((field) => field.name !== name), info.name);
        });
      }
      const t = quoteIdent(info.name);
      if (patch.required !== undefined && patch.required !== current.required) {
        await client.query(`ALTER TABLE ${t} ALTER COLUMN ${quoteIdent(name)} ${patch.required ? "SET" : "DROP"} NOT NULL`);
      }
      let emptied: string[] = [];
      if (choicesChanged && next.options.choices) {
        // A changed question can drop options that rows still hold; those values become empty
        // rather than blocking the new constraint, and their cells go with them (below), so the
        // fill job decides them again — a `manual` cell would otherwise keep the row empty for good.
        if (isAiColumn(current)) {
          const result = await client.query<{ id: string }>(
            `UPDATE ${t} SET ${quoteIdent(name)} = NULL WHERE ${quoteIdent(name)} IS NOT NULL AND NOT (${quoteIdent(name)} = ANY($1::text[])) RETURNING id`,
            [next.options.choices],
          );
          emptied = result.rows.map((emptiedRow) => String(emptiedRow.id));
        }
        await client.query(`ALTER TABLE ${t} DROP CONSTRAINT IF EXISTS ${quoteIdent(choicesConstraintName(info.name, name))}`);
        await client.query(`ALTER TABLE ${t} ADD ${choicesConstraint(next, info.name)}`);
      }
      await asOwner();
      if (emptied.length > 0) {
        await client.query(
          `DELETE FROM kyoube_meta.decision_cells
            WHERE field_id = (SELECT id FROM kyoube_meta.fields WHERE table_id = $1 AND name = $2) AND row_id = ANY($3::uuid[])`,
          [row.id, name, emptied],
        );
      }
      await client.query(
        "UPDATE kyoube_meta.fields SET display_name = $3, description = $4, required = $5, options = $6, updated_at = now() WHERE table_id = $1 AND name = $2",
        [row.id, name, next.displayName, next.description, next.required, JSON.stringify(next.options)],
      );
      return info.name;
    }, audit));
    return this.getTable(scope, info.name);
  }

  /**
   * The table's own id, which a table dropped and made again under the same name does not share.
   * Only the guardrail's fingerprint uses it; it is never returned to a caller.
   */
  async tableId(scope: CompanyScope, name: string): Promise<string> {
    return (await this.tableRow(scope, assertIdentifier(name, "table name"))).id;
  }

  /**
   * `before` is the guardrail's check of an agent's call (see `changing`), given the id of the table
   * the removal will act on.
   */
  async removeField(scope: CompanyScope, table: string, fieldName: string, hard: boolean, audit?: AuditPlan<string>, before?: (tableId: string) => Promise<void>): Promise<TableInfo> {
    const row = await this.tableRow(scope, assertIdentifier(table, "table name"));
    const name = assertIdentifier(fieldName, "field name");
    const info = await this.hydrate(row);
    // Dropping a relation column drops its foreign key, which locks the table it points at.
    const removed = removable(info, name);
    const target = hard && removed.kind === "relation" ? await this.tableRow(scope, removed.options.relationTable!).catch(() => null) : null;
    const gated = new Set([row.id, ...(target ? [target.id] : [])]);
    // The removal's own checks, on the table as it is after a wait: the field is there and feeds no
    // AI column, and the table its foreign key locks is one the gate was asked about.
    const fits = async (db: Queryable, now: TableInfo) => {
      const field = removable(now, name);
      if (hard) await this.sameTargets(db, scope, [field], gated, "optional");
    };
    await this.changing(target ? [row, target] : [row], () => this.run(scope, async (scoped) => {
      const { client, asOwner } = scoped;
      await this.lockedTable(scoped, scope, row, "ACCESS EXCLUSIVE", (now) => fits(client, now));
      const t = quoteIdent(info.name);
      await client.query(`ALTER TABLE ${t} DROP CONSTRAINT IF EXISTS ${quoteIdent(choicesConstraintName(info.name, name))}`);
      if (hard) await client.query(`ALTER TABLE ${t} DROP COLUMN ${quoteIdent(name)}`);
      else {
        await client.query(`ALTER TABLE ${t} ALTER COLUMN ${quoteIdent(name)} DROP NOT NULL`);
        const trash = trashName(name, Date.now());
        try {
          await client.query(`ALTER TABLE ${t} RENAME COLUMN ${quoteIdent(name)} TO ${quoteIdent(trash)}`);
        } catch (error) {
          if (isDuplicateNameError(error)) throw new DataError("conflict", `a trashed column already uses the name "${trash}"; try again in a second`);
          throw error;
        }
      }
      await asOwner();
      await client.query("DELETE FROM kyoube_meta.fields WHERE table_id = $1 AND name = $2", [row.id, name]);
      return info.name;
    }, audit), before && (async () => {
      await fits(this.pool, (await this.sameTable(this.pool, scope, row)).info);
      await before(row.id);
    }));
    return this.getTable(scope, info.name);
  }

  /** `before` as for `removeField`. */
  async dropTable(scope: CompanyScope, table: string, hard: boolean, audit?: AuditPlan<string>, before?: (tableId: string) => Promise<void>): Promise<void> {
    const row = await this.tableRow(scope, assertIdentifier(table, "table name"));
    const trash = trashName(row.name, Date.now());
    // Dropped for good, the table takes its foreign keys with it, which lock the tables they point at.
    const targets = hard ? await this.relationTargets(this.pool, scope, (await this.hydrate(row)).fields) : [];
    const gated = new Set([row.id, ...targets.map((target) => target.id)]);
    await this.changing([row, ...targets], () => this.run(scope, async (scoped) => {
      const { client, asOwner } = scoped;
      // Ruling P4-R16: the reference check reads kyoube_meta, so it runs as the owner and — the
      // point of the ruling — *inside* this transaction, on the same snapshot as the drop. Run
      // before the transaction (as it was), it could pass while another session was still
      // committing a relation field, and the drop would go ahead on a referenced table.
      await this.lockedTable(scoped, scope, row, "ACCESS EXCLUSIVE", async (now) => {
        if (hard) await this.sameTargets(client, scope, now.fields, gated, "optional");
        await this.assertNotReferenced(client, scope, row.name);
      });
      if (hard) await client.query(`DROP TABLE ${quoteIdent(row.name)} CASCADE`);
      else {
        try {
          await client.query(`ALTER TABLE ${quoteIdent(row.name)} RENAME TO ${quoteIdent(trash)}`);
        } catch (error) {
          if (isDuplicateNameError(error)) throw new DataError("conflict", `a trashed table already uses the name "${trash}"; try again in a second`);
          throw error;
        }
      }
      await asOwner();
      if (hard) await client.query("DELETE FROM kyoube_meta.tables WHERE id = $1", [row.id]);
      else await client.query("UPDATE kyoube_meta.tables SET status = 'trashed', trash_name = $2, trashed_at = now(), updated_at = now() WHERE id = $1", [row.id, trash]);
      return row.name;
    }, audit), before && (async () => {
      const now = await this.sameTable(this.pool, scope, row);
      if (hard) await this.sameTargets(this.pool, scope, now.info.fields, gated, "optional");
      await before(row.id);
    }));
  }

  /** `before` as for `removeField`. */
  async renameTable(scope: CompanyScope, table: string, newName: string, audit?: AuditPlan<string>, before?: (tableId: string) => Promise<void>): Promise<TableInfo> {
    const row = await this.tableRow(scope, assertIdentifier(table, "table name"));
    const target = assertIdentifier(newName, "table name");
    const free = async () => {
      const taken = await this.pool.query("SELECT 1 FROM kyoube_meta.tables WHERE company_id = $1 AND name = $2 AND status = 'active'", [scope.companyId, target]);
      if (taken.rowCount) throw new DataError("conflict", `table "${target}" already exists`);
    };
    await free();
    await this.changing([row], () => this.run(scope, async (scoped) => {
      const { client, asOwner } = scoped;
      // The fields as they are now: their choices constraints (named after the *old* table name)
      // need renaming alongside the table itself, below.
      const info = await this.lockedTable(scoped, scope, row, "ACCESS EXCLUSIVE");
      await client.query(`ALTER TABLE ${quoteIdent(row.name)} RENAME TO ${quoteIdent(target)}`);
      // Postgres does not rename constraints when their table is renamed, so a
      // choices CHECK constraint would otherwise keep living under its old name.
      // updateField() computes the constraint name to DROP from the *current*
      // table name, so left alone it would find nothing to drop and just ADD a
      // second, differently-named constraint alongside the stale one -- the two
      // CHECKs both apply, so the field's allowed values become their intersection.
      for (const field of info.fields) {
        if (field.options.choices) {
          await client.query(
            `ALTER TABLE ${quoteIdent(target)} RENAME CONSTRAINT ${quoteIdent(choicesConstraintName(row.name, field.name))} TO ${quoteIdent(choicesConstraintName(target, field.name))}`,
          );
        }
      }
      await asOwner();
      await client.query("UPDATE kyoube_meta.tables SET name = $2, updated_at = now() WHERE id = $1", [row.id, target]);
      // The physical FK (if any) follows the rename automatically, but every OTHER
      // active table's relation field metadata still names this table by its old
      // name and must be rewritten to match, or getTable()/fieldTypeMap() on the
      // referencing table would report a relationTable that no longer resolves.
      const dependents = await client.query<{ id: string }>(
        `SELECT f.id FROM kyoube_meta.fields f
           JOIN kyoube_meta.tables t ON t.id = f.table_id
          WHERE t.company_id = $1 AND t.status = 'active' AND f.kind = 'relation' AND f.options ->> 'relationTable' = $2`,
        [scope.companyId, row.name],
      );
      for (const dependent of dependents.rows) {
        await client.query(
          "UPDATE kyoube_meta.fields SET options = jsonb_set(options, '{relationTable}', to_jsonb($2::text)), updated_at = now() WHERE id = $1",
          [dependent.id, target],
        );
      }
      return target;
    }, audit), before && (async () => {
      await this.sameTable(this.pool, scope, row);
      await free();
      await before(row.id);
    }));
    return this.getTable(scope, target);
  }

  async createIndex(scope: CompanyScope, table: string, fields: string[], unique: boolean, audit?: AuditPlan<string>): Promise<{ name: string }> {
    const info = await this.getTable(scope, table);
    if (fields.length === 0 || fields.length > 4) throw new DataError("invalid", "an index needs 1-4 fields");
    const map = this.fieldTypeMap(info);
    const names = fields.map((field) => { if (!Object.hasOwn(map, field)) throw new DataError("not_found", `field "${field}" not found`); return field; });
    const name = `${info.name}_${names.join("_")}_idx`.slice(0, 63);
    const row = await this.tableRow(scope, info.name);
    // No IF NOT EXISTS: a duplicate index name should fail, and now maps to a
    // "conflict" DataError via run()/mapPgError instead of silently no-op'ing.
    await this.changing([row], () => this.run(scope, async (scoped) => {
      await this.lockedTable(scoped, scope, row, "SHARE");
      await scoped.client.query(`CREATE ${unique ? "UNIQUE " : ""}INDEX ${quoteIdent(name)} ON ${quoteIdent(info.name)} (${names.map(quoteIdent).join(", ")})`);
      return info.name;
    }, audit));
    return { name };
  }

  async purgeTrash(
    scope: CompanyScope,
    olderThanMs: number,
    now: number = Date.now(),
    audit?: AuditPlan<{ droppedTables: string[]; droppedColumns: string[] }>,
  ): Promise<{ droppedTables: string[]; droppedColumns: string[] }> {
    const cutoff = Math.floor((now - olderThanMs) / 1000);
    const droppedTables: string[] = [];
    const droppedColumns: string[] = [];
    // Each drop goes through the index builds' gate for the active tables it locks; one still being
    // built at the bound is left for the next purge, the rest go ahead.
    const planned = await this.run(scope, (scoped) => this.staleTrash(scoped, scope, cutoff));
    if (planned.tables.length + planned.columns.length === 0) return { droppedTables, droppedColumns };
    const locked = [...new Set([...planned.tables, ...planned.columns].flatMap((item) => item.locks))];
    await this.indexBuilds.gate.changeFree(locked, (free) => this.run(scope, async (scoped) => {
      const { client, asOwner } = scoped;
      // Read again in the purge's own transaction; a drop that locks a table not let through waits for the next purge.
      const stale = await this.staleTrash(scoped, scope, cutoff);
      const clear = (item: { locks: string[] }) => item.locks.every((id) => free.has(id));
      for (const table of stale.tables) {
        if (clear(table)) { await client.query(`DROP TABLE ${quoteIdent(table.name)} CASCADE`); droppedTables.push(table.name); }
      }
      for (const column of stale.columns) {
        if (clear(column)) { await client.query(`ALTER TABLE ${quoteIdent(column.table)} DROP COLUMN ${quoteIdent(column.column)}`); droppedColumns.push(`${column.table}.${column.column}`); }
      }
      await asOwner();
      if (droppedTables.length > 0) await client.query("DELETE FROM kyoube_meta.tables WHERE company_id = $1 AND status = 'trashed' AND trash_name = ANY($2)", [scope.companyId, droppedTables]);
      return { droppedTables, droppedColumns };
    }, audit));
    return { droppedTables, droppedColumns };
  }

  /**
   * The trash older than `cutoff`, each with the ids of the active tables its drop locks: a trashed
   * column's own table, and the table a foreign key it drops points at (a trashed relation table's,
   * or a trashed relation column's). Read on the purge's transaction, which ends in the company role.
   */
  private async staleTrash(scoped: ScopedClient, scope: CompanyScope, cutoff: number): Promise<{ tables: Array<{ name: string; locks: string[] }>; columns: Array<{ table: string; column: string; locks: string[] }> }> {
    const { client, asOwner, asCompany } = scoped;
    const tables = await client.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE '\\_trash\\_%'", [scope.schema]);
    const columns = await client.query<{ table_name: string; column_name: string }>(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1 AND column_name LIKE '\\_trash\\_%' AND table_name NOT LIKE '\\_trash\\_%'",
      [scope.schema],
    );
    const keys = await client.query<{ table_name: string; column_name: string; target: string }>(
      `SELECT src.relname AS table_name, att.attname AS column_name, dst.relname AS target
         FROM pg_constraint c
         JOIN pg_class src ON src.oid = c.conrelid
         JOIN pg_class dst ON dst.oid = c.confrelid
         JOIN pg_attribute att ON att.attrelid = c.conrelid AND att.attnum = c.conkey[1]
        WHERE c.contype = 'f' AND src.relnamespace = to_regnamespace($1)`,
      [scope.schema],
    );
    await asOwner();
    const active = await client.query<{ id: string; name: string }>("SELECT id::text AS id, name FROM kyoube_meta.tables WHERE company_id = $1 AND status = 'active'", [scope.companyId]);
    await asCompany();
    const ids = new Map(active.rows.map((row) => [row.name, row.id]));
    const locks = (names: string[]) => [...new Set(names.flatMap((name) => (ids.has(name) ? [ids.get(name)!] : [])))];
    const targets = (table: string, column?: string) => keys.rows.filter((key) => key.table_name === table && (column === undefined || key.column_name === column)).map((key) => key.target);
    return {
      tables: tables.rows.filter(({ table_name }) => this.trashStamp(table_name) <= cutoff).map(({ table_name }) => ({ name: table_name, locks: locks(targets(table_name)) })),
      columns: columns.rows.filter(({ column_name }) => this.trashStamp(column_name) <= cutoff).map(({ table_name, column_name }) => ({ table: table_name, column: column_name, locks: locks([table_name, ...targets(table_name, column_name)]) })),
    };
  }

  private trashStamp(name: string): number {
    const match = /_(\d+)$/.exec(name);
    return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
  }

  /**
   * Refuses when some OTHER active table has an active relation field pointing at `tableName`.
   * Takes the queryable to read from so the caller can run it on its own transaction's client
   * (ruling P4-R16) rather than separately on the pool.
   */
  private async assertNotReferenced(db: Pool | PoolClient, scope: CompanyScope, tableName: string): Promise<void> {
    const result = await db.query<{ table_name: string; field_name: string }>(
      `SELECT t.name AS table_name, f.name AS field_name
         FROM kyoube_meta.fields f
         JOIN kyoube_meta.tables t ON t.id = f.table_id
        WHERE t.company_id = $1 AND t.status = 'active' AND t.name <> $2
          AND f.kind = 'relation' AND f.options ->> 'relationTable' = $2
        LIMIT 1`,
      [scope.companyId, tableName],
    );
    const ref = result.rows[0];
    if (ref) throw new DataError("conflict", `table "${tableName}" is referenced by "${ref.table_name}"."${ref.field_name}"; remove that field first`);
  }

  /**
   * The table a change was decided on, read again by name after the change has waited (Phase B
   * review, I-1). A change reads its table first, then may wait: at the index builds' gate (up to
   * 15 s) and, for an agent's drop, rename or field removal, through the guardrail's check (up to
   * 12 s). It then acts on the table by name and on its metadata by id; had another table taken the
   * name meanwhile, the change would hit that table while writing the old one's metadata. So the name
   * must still be the same table's: gone gives the usual not_found, another table `conflict`. Returns
   * the table's row and fields as they are now, for the change's own checks.
   */
  private async sameTable(db: Queryable, scope: CompanyScope, decided: { id: string; name: string }): Promise<{ row: TableRow; info: TableInfo }> {
    const row = await this.tableRow(scope, decided.name, db);
    if (row.id !== decided.id) throw replaced(decided.name);
    return { row, info: await this.hydrate(row, db) };
  }

  /**
   * `sameTable` as the first thing a change does on its own transaction: the table is locked by
   * name in the mode its change takes anyway (so the change waits no longer than it did), and its
   * metadata is then read on the same transaction. Every change to a table's name or columns takes
   * that lock in its first statement and writes the metadata in the same transaction, so what is
   * read here is what the change acts on until it commits. `check` runs on that, as the owner (it
   * may read `kyoube_meta`); the session is back in the company role when this returns.
   */
  private async lockedTable(scoped: ScopedClient, scope: CompanyScope, decided: { id: string; name: string }, mode: "ACCESS EXCLUSIVE" | "SHARE", check?: (now: TableInfo) => Promise<void> | void): Promise<TableInfo> {
    const { client, asOwner, asCompany } = scoped;
    try {
      await client.query(`LOCK TABLE ${quoteIdent(decided.name)} IN ${mode} MODE`);
    } catch (error) {
      if (sqlState(error) === "42P01") throw new DataError("not_found", `table "${decided.name}" not found`);
      throw error;
    }
    await asOwner();
    const { info } = await this.sameTable(client, scope, decided);
    await check?.(info);
    await asCompany();
    return info;
  }

  /** The active tables these fields' relations point at (their foreign keys lock them); a missing one is left out. */
  private async relationTargets(db: Queryable, scope: CompanyScope, fields: readonly FieldSpec[]): Promise<TableRow[]> {
    const targets: TableRow[] = [];
    for (const field of fields) {
      if (field.kind !== "relation") continue;
      const target = await this.tableRow(scope, field.options.relationTable!, db).catch((error: unknown) => {
        if (error instanceof DataError && error.code === "not_found") return null;
        throw error;
      });
      if (target) targets.push(target);
    }
    return targets;
  }

  /**
   * After a wait: the tables these fields' relations point at must still be ones the gate was asked
   * about (`gated`, by id), or a build of a table that took one's name could be running while the
   * change locks it. A missing target is the usual not_found when the change needs it
   * ("required": it makes the foreign key), and is skipped when the change only drops one.
   */
  private async sameTargets(db: Queryable, scope: CompanyScope, fields: readonly FieldSpec[], gated: ReadonlySet<string>, missing: "required" | "optional"): Promise<void> {
    for (const field of fields) {
      if (field.kind !== "relation") continue;
      const name = field.options.relationTable!;
      const [target] = missing === "required" ? [await this.tableRow(scope, name, db)] : await this.relationTargets(db, scope, [field]);
      if (target && !gated.has(target.id)) throw replaced(name);
    }
  }

  private async tableRow(scope: CompanyScope, name: string, db: Queryable = this.pool): Promise<TableRow> {
    const result = await db.query<TableRow>(
      "SELECT id, name, display_name, description, created_at, updated_at FROM kyoube_meta.tables WHERE company_id = $1 AND name = $2 AND status = 'active'",
      [scope.companyId, name],
    );
    if (!result.rows[0]) throw new DataError("not_found", `table "${name}" not found`);
    return result.rows[0];
  }

  private async hydrate(row: TableRow, db: Queryable = this.pool): Promise<TableInfo> {
    const fields = await db.query<FieldRow>(
      "SELECT name, display_name, description, kind, required, options, position FROM kyoube_meta.fields WHERE table_id = $1 ORDER BY position, name",
      [row.id],
    );
    return toTableInfo(row, fields.rows);
  }

  private async insertFieldRows(client: PoolClient, tableId: string, fields: FieldSpec[], startPosition: number): Promise<void> {
    let position = startPosition;
    for (const field of fields) {
      await client.query(
        "INSERT INTO kyoube_meta.fields (table_id, name, display_name, description, kind, required, options, position) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [tableId, field.name, field.displayName, field.description, field.kind, field.required, JSON.stringify(field.options), position++],
      );
    }
  }
}
