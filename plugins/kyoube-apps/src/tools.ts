import type { PluginContext, PluginToolDeclaration } from "@paperclipai/plugin-sdk";
import { z } from "zod";
import { FIELD_KINDS } from "./data/field-kinds.js";
import { ACCESS_LEVELS } from "./data/permissions.js";
import type { DataService } from "./data/service.js";
import { GUARD_NOTE, guardFrom, guardToolParams } from "./decisions/guardrail.js";
import { declarationsFor, registerToolHandlers, type ToolDefinition } from "./tool-runtime.js";

const identifier = z.string().min(1).max(63).describe("lowercase snake_case name, e.g. contacts");
const fieldSpec = z.object({
  name: identifier,
  kind: z.enum(FIELD_KINDS).describe("text | long_text | integer | decimal | boolean | date | datetime | json | select | multi_select | relation | email | url"),
  displayName: z.string().optional(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  options: z.object({
    choices: z.array(z.string()).optional().describe("for select / multi_select"),
    decision: z.unknown().optional().describe("for an AI column: { question: {type: choice|score|check, …}, sourceFields: [field names], advisory?: true } (see the kyoube-decisions skill); kind must be select for choice/score and boolean for check"),
    relationTable: identifier.optional().describe("for relation: the table the field points to"),
  }).optional(),
});
const where = z.unknown().describe('filter: { field, op, value } with op in eq|neq|gt|gte|lt|lte|in|contains|starts_with|is_null|is_not_null, or { and: [...] } | { or: [...] } | { not: {...} }');
const rowTarget = { ids: z.array(z.string()).max(500).optional().describe("row ids (uuid), at most 500 per call"), where: where.optional() };

/**
 * The data tools' parameters, the one source for what a data call takes: the agent tools parse them
 * as they are, and the REST bodies (api-routes.ts) and the Data pages' actions and reads
 * (data/actions.ts) parse schemas derived from them, so each surface refuses a bad input the same
 * way. Two tools keep their schema in their entry (data_count, data_sql_select); `dataToolParams`
 * reads those.
 */
export const DATA_TOOL_PARAMS = {
  describeTable: z.object({ table: identifier }),
  listReview: z.object({ table: identifier, field: identifier.optional(), limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).optional() }),
  createTable: z.object({ name: identifier, displayName: z.string().optional(), description: z.string().optional(), fields: z.array(fieldSpec).max(100) }),
  addField: z.object({ table: identifier, field: fieldSpec }),
  updateField: z.object({ table: identifier, field: identifier, displayName: z.string().optional(), description: z.string().nullable().optional(), required: z.boolean().optional(), choices: z.array(z.string()).optional(), decision: z.unknown().optional().describe("an AI column's new question and sources") }),
  removeField: z.object({ table: identifier, field: identifier, ...guardToolParams }),
  dropTable: z.object({ table: identifier, ...guardToolParams }),
  renameTable: z.object({ table: identifier, newName: identifier, ...guardToolParams }),
  createIndex: z.object({ table: identifier, fields: z.array(identifier).min(1).max(4), unique: z.boolean().optional() }),
  insert: z.object({ table: identifier, rows: z.array(z.record(z.string(), z.unknown())).min(1).max(500) }),
  update: z.object({ table: identifier, ...rowTarget, patch: z.record(z.string(), z.unknown()), ...guardToolParams }),
  delete: z.object({ table: identifier, ...rowTarget, ...guardToolParams }),
  get: z.object({ table: identifier, id: z.string() }),
  query: z.object({ table: identifier, where: where.optional(), orderBy: z.array(z.object({ field: z.string(), direction: z.enum(["asc", "desc"]).optional() })).optional(), limit: z.number().int().optional(), offset: z.number().int().optional(), fields: z.array(z.string()).optional() }),
};

/** A data tool's parameter schema, by the tool's name. */
export function dataToolParams(name: string): z.ZodObject {
  const schema = TOOL_DEFINITIONS.find((tool) => tool.name === name)?.schema;
  if (!(schema instanceof z.ZodObject)) throw new Error(`no data tool ${name} with an object schema`);
  return schema;
}

export const TOOL_DEFINITIONS: ToolDefinition<DataService>[] = [
  { name: "data_list_tables", displayName: "List tables", description: "List the organisation database tables in this company with their fields.", schema: z.object({}), run: (s, c, a) => s.listTables(c, a) },
  { name: "data_describe_table", displayName: "Describe table", description: "Show one table: fields, kinds, choices, relations, and system columns (id, created_at, updated_at).", schema: DATA_TOOL_PARAMS.describeTable, run: (s, c, a, p) => s.describeTable(c, a, p.table) },
  { name: "data_list_review", displayName: "List AI cells to review", description: "List the rows whose AI column answers are waiting for a person: row id, field, the model's suggestion and its confidence. No row values; read the rows with data_get. Bring these to the person who started the task rather than deciding them yourself.", schema: DATA_TOOL_PARAMS.listReview, run: (s, c, a, p) => s.listReview(c, a, p.table, { field: p.field ?? null, limit: p.limit, offset: p.offset }) },
  { name: "data_create_table", displayName: "Create table", description: "Create a table with typed fields. Every table automatically gets id (uuid), created_at, updated_at, created_by_kind, created_by_id. Requires schema access.", schema: DATA_TOOL_PARAMS.createTable, run: (s, c, a, p) => s.createTable(c, a, { name: p.name, displayName: p.displayName, description: p.description, fields: p.fields }) },
  { name: "data_add_field", displayName: "Add field", description: "Add a field (column) to an existing table. Requires schema access.", schema: DATA_TOOL_PARAMS.addField, run: (s, c, a, p) => s.addField(c, a, p.table, p.field) },
  { name: "data_update_field", displayName: "Update field", description: "Change a field's display name, description, required flag, or choices (select/multi_select). Kinds cannot change. Requires schema access.", schema: DATA_TOOL_PARAMS.updateField, run: (s, c, a, p) => s.updateField(c, a, p.table, p.field, { displayName: p.displayName, description: p.description, required: p.required, choices: p.choices, decision: p.decision }) },
  { name: "data_remove_field", displayName: "Remove field", description: `Remove a field. Recoverable for 30 days unless the company enabled hard deletes. Requires schema access.${GUARD_NOTE}`, schema: DATA_TOOL_PARAMS.removeField, run: (s, c, a, p) => s.removeField(c, a, p.table, p.field, guardFrom(p)) },
  { name: "data_drop_table", displayName: "Drop table", description: `Drop a table. Recoverable for 30 days unless the company enabled hard deletes. Requires schema access.${GUARD_NOTE}`, schema: DATA_TOOL_PARAMS.dropTable, run: (s, c, a, p) => s.dropTable(c, a, p.table, guardFrom(p)) },
  { name: "data_rename_table", displayName: "Rename table", description: `Rename a table. Requires schema access.${GUARD_NOTE}`, schema: DATA_TOOL_PARAMS.renameTable, run: (s, c, a, p) => s.renameTable(c, a, p.table, p.newName, guardFrom(p)) },
  { name: "data_create_index", displayName: "Create index", description: "Create an index (optionally unique) on 1-4 fields of a table. Requires schema access.", schema: DATA_TOOL_PARAMS.createIndex, run: (s, c, a, p) => s.createIndex(c, a, p.table, p.fields, p.unique ?? false) },
  { name: "data_insert", displayName: "Insert rows", description: "Insert 1-500 rows, and at most 5000 bound values per call (one per field of the table, plus two per row), so a very wide table takes fewer rows at a time. Values are validated against field kinds (dates YYYY-MM-DD, select values from choices, relation = uuid of the target row). Returns the created rows. Requires write access.", schema: DATA_TOOL_PARAMS.insert, run: (s, c, a, p) => s.insert(c, a, p.table, p.rows) },
  { name: "data_update", displayName: "Update rows", description: `Update rows selected by ids or a where filter (exactly one; at most 500 ids). At most 1000 rows per call. Requires write access.${GUARD_NOTE}`, schema: DATA_TOOL_PARAMS.update, run: (s, c, a, p) => s.update(c, a, p.table, { ids: p.ids, where: p.where }, p.patch, undefined, guardFrom(p)) },
  { name: "data_delete", displayName: "Delete rows", description: `Delete rows selected by ids or a where filter (exactly one; at most 500 ids). At most 1000 rows per call. Requires write access.${GUARD_NOTE}`, schema: DATA_TOOL_PARAMS.delete, run: (s, c, a, p) => s.delete(c, a, p.table, { ids: p.ids, where: p.where }, undefined, guardFrom(p)) },
  { name: "data_get", displayName: "Get row", description: "Fetch a single row from a table by its id.", schema: DATA_TOOL_PARAMS.get, run: (s, c, a, p) => s.get(c, a, p.table, p.id) },
  { name: "data_query", displayName: "Query rows", description: "Query rows with an optional where filter, orderBy, limit (max 1000, default 50), offset, and a field list.", schema: DATA_TOOL_PARAMS.query, run: (s, c, a, p) => s.query(c, a, p.table, { where: p.where, orderBy: p.orderBy, limit: p.limit, offset: p.offset, fields: p.fields }) },
  { name: "data_count", displayName: "Count rows", description: "Count rows matching an optional where filter.", schema: z.object({ table: identifier, where: where.optional() }), run: async (s, c, a, p) => ({ count: await s.count(c, a, p.table, p.where) }) },
  { name: "data_sql_select", displayName: "Read-only SQL", description: "Run one read-only SELECT (joins, aggregates, CTEs allowed) over this company's own tables, written as bare names with no schema prefix. Postgres catalogs and other companies' tables are rejected; use data_describe_table to introspect. Only allowlisted functions may be called (common aggregate, string, math, date, JSON, array and window builtins) - no pg_* function; casts only to text, varchar, char, the integer, numeric and float types, boolean, date, time(tz), timestamp(tz), interval, json(b), uuid, bytea and their [] arrays. No comments, dollar quoting or E''/U&''/B''/X''/N'' strings, and no non-ASCII outside quoted strings: pass such text as a $n param. Names are plain or quoted printable ASCII (no \", * or spaces at either end), max 63 chars; numbers in decimal digits (no 1e5, 0x1F, 1_000). A function in FROM needs an alias (FROM generate_series(1, 3) AS g, not FROM generate_series(1, 3)). A qualified name must be a column: name a subquery's or FROM function's columns (generate_series(1, 3) AS g(n)) and use those. Use $1, $2 placeholders with params. Max 1000 rows and 4 MiB of rows, and 5 s; truncated: true means there were more, and rows holds the first ones in the query's order. Rows past the cut are not read, so an error only a later row would raise is not reported.", schema: z.object({ sql: z.string().min(1).max(20_000), params: z.array(z.unknown()).max(50).optional() }), run: (s, c, a, p, call) => s.sqlSelect(c, a, p.sql, p.params ?? [], { caller: call?.caller }) },
  { name: "data_my_access", displayName: "My data access", description: `Show your access level (${ACCESS_LEVELS.join(" < ")}) and how to request more.`, schema: z.object({}), run: (s, c, a) => s.myAccess(c, a) },
];

export const toolDeclarations = (): PluginToolDeclaration[] => declarationsFor(TOOL_DEFINITIONS);
export const registerTools = (ctx: PluginContext, service: DataService): void => registerToolHandlers(ctx, TOOL_DEFINITIONS, service);
