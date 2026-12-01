import { bridgeErrorMessage } from "@kyoube/plugin-kit/ui";

export type UiFieldKind = "text" | "long_text" | "integer" | "decimal" | "boolean" | "date" | "datetime" | "json" | "select" | "multi_select" | "relation" | "email" | "url";
export type UiQuestion =
  | { type: "choice"; instructions: string; options: Record<string, string | null>; review?: number }
  | { type: "score"; instructions: string; levels: string[]; review?: number }
  | { type: "check"; statement: string; review?: number };
export interface UiAiColumn { question: UiQuestion; sourceFields: string[]; advisory?: boolean }
export interface UiField { name: string; displayName: string; description: string | null; kind: UiFieldKind; required: boolean; options: { choices?: string[]; relationTable?: string; decision?: UiAiColumn }; position: number }
export interface UiTable { name: string; displayName: string; description: string | null; fields: UiField[]; createdAt: string; updatedAt: string }

export function formatCell(kind: UiFieldKind | "system", value: unknown): string {
  if (value === null || value === undefined) return "";
  switch (kind) {
    case "boolean": return value ? "Yes" : "No";
    case "datetime": return new Date(String(value)).toLocaleString();
    case "multi_select": return Array.isArray(value) ? value.join(", ") : String(value);
    case "json": return JSON.stringify(value);
    case "relation": return `${String(value).slice(0, 8)}…`;
    default: return String(value);
  }
}

export function parseCellInput(kind: UiFieldKind, text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "" && kind !== "boolean") return null;
  switch (kind) {
    case "integer": case "decimal": return Number(trimmed);
    case "boolean": return trimmed === "true";
    case "multi_select": return trimmed.split(",").map((item) => item.trim()).filter(Boolean);
    case "json":
      try { return JSON.parse(trimmed); } catch { throw new Error("Invalid JSON"); }
    default: return trimmed;
  }
}

export function emptyRow(fields: UiField[]): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const field of fields) row[field.name] = field.kind === "boolean" ? false : "";
  return row;
}

/** What the Data and Apps pages show the user when a bridge call fails: the kit's bridgeErrorMessage (ruling P3-R17). */
export function errorText(error: unknown): string {
  return bridgeErrorMessage(error);
}

/**
 * Prefill value for `RowForm`'s per-field text state. `kind === "json"` must
 * be checked before `Array.isArray`: a json cell can hold an array, and that
 * still needs `JSON.stringify` (round-trippable through `parseCellInput`),
 * not a comma-join (which drops structure and fails to parse back as JSON).
 */
export function initialFormValue(field: UiField, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (field.kind === "json") return JSON.stringify(value);
  if (Array.isArray(value)) return (value as string[]).join(", ");
  return String(value);
}

/** First remaining table name after dropping `droppedName`, or `null` if none remain. */
export function nextSelectedAfterDrop(tables: UiTable[] | null, droppedName: string): string | null {
  return tables?.find((item) => item.name !== droppedName)?.name ?? null;
}

/**
 * Decide which table name should stay selected given the current table list.
 * Returns `selected` unchanged while `tables` is `null` — per
 * `PluginDataResult.data`'s documented contract ("`null` while loading or on
 * error"), that covers not just the initial load but every `refresh()`, so
 * treating "unknown yet" the same as "invalid" would drop a good selection
 * on every schema-changing refresh. Once `tables` is a real (possibly empty)
 * array, keeps `selected` only if it still names a table in that array,
 * otherwise falls back to the first table, or `null` if the list is empty.
 */
export function resolveSelectedTable(tables: UiTable[] | null, selected: string | null): string | null {
  if (!tables) return selected;
  if (selected && tables.some((item) => item.name === selected)) return selected;
  return tables[0]?.name ?? null;
}
