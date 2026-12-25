import { z } from "zod";
import { UUID_RE } from "@kyoube/plugin-kit/worker";
import { DataError } from "./errors.js";
import { assertIdentifier, quoteIdent, quoteLiteral } from "./identifiers.js";
import { parseQuestion, UNSURE, type Question } from "../decisions/contract.js";
import { formatIssues } from "../zod-issues.js";

export const MAX_AI_SOURCE_FIELDS = 20;
/** The existing limit on select choices (fieldSchema below). */
export const MAX_AI_CHOICES = 200;

/** An AI column (docs/decisions.md, spec §4): the question the fill job asks, and the fields it reads. */
export interface AiColumnDefinition { question: Question; sourceFields: string[]; advisory?: boolean }

export const FIELD_KINDS = ["text", "long_text", "integer", "decimal", "boolean", "date", "datetime", "json", "select", "multi_select", "relation", "email", "url"] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];

export interface FieldOptions {
  choices?: string[];
  relationTable?: string;
  decision?: AiColumnDefinition;
}

export interface FieldSpec {
  name: string;
  displayName: string;
  description: string | null;
  kind: FieldKind;
  required: boolean;
  options: FieldOptions;
}

/** A select field's choices, as a new field takes them and as a change to its choices takes them. */
/** The most choices a select field can have. */
export const MAX_CHOICES = 200;

const choicesSchema = z.array(z.string().trim().min(1).max(120)).max(MAX_CHOICES);

const fieldSchema = z.object({
  name: z.string(),
  displayName: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  kind: z.enum(FIELD_KINDS),
  required: z.boolean().optional(),
  options: z.object({
    choices: choicesSchema.optional(),
    relationTable: z.string().optional(),
    decision: z.unknown().optional(),
  }).optional(),
});

/** New choices for an existing select field, checked as a new field's are: at least one, trimmed, none empty, at most 120 characters each and 200 in all. */
export function normalizeChoices(raw: unknown): string[] {
  const parsed = choicesSchema.safeParse(raw);
  if (!parsed.success) throw new DataError("invalid", `invalid choices: ${parsed.error.issues.map((issue) => `${["choices", ...issue.path].join(".")} ${issue.message}`).join("; ")}`);
  if (parsed.data.length === 0) throw new DataError("invalid", "choices must not be empty");
  return [...new Set(parsed.data)];
}

const aiColumnSchema = z.object({
  question: z.unknown(),
  sourceFields: z.array(z.string()).min(1).max(MAX_AI_SOURCE_FIELDS),
  advisory: z.boolean().optional(),
}).strict();

export function aiColumnKind(question: Question): FieldKind {
  return question.type === "check" ? "boolean" : "select";
}

/** A choice's option keys (never `unsure`, which leaves the cell for review) or a score's levels, in order. */
export function aiColumnChoices(question: Question): string[] | undefined {
  if (question.type === "choice") return Object.keys(question.options).filter((key) => key !== UNSURE);
  if (question.type === "score") return [...question.levels];
  return undefined;
}

export function isAiColumn(field: { options: FieldOptions }): boolean {
  return field.options.decision !== undefined;
}

export function normalizeAiColumn(name: string, kind: FieldKind, required: boolean, choices: string[] | undefined, raw: unknown): AiColumnDefinition {
  const parsed = aiColumnSchema.safeParse(raw);
  if (!parsed.success) throw new DataError("invalid", `invalid AI column "${name}": ${parsed.error.issues.map((issue) => `options.decision.${issue.path.join(".")} ${issue.message}`).join("; ")}`);
  const question = parseQuestion(parsed.data.question, "options.decision.question");
  const expected = aiColumnKind(question);
  if (kind !== expected) throw new DataError("invalid", `AI column "${name}" asks a ${question.type} question, so its kind must be ${expected}`);
  if (required) throw new DataError("invalid", `AI column "${name}" cannot be required: a cell waiting for review is empty`);
  if (choices !== undefined) throw new DataError("invalid", `the choices of AI column "${name}" come from its question; leave options.choices out`);
  const derived = aiColumnChoices(question);
  if (derived && derived.length > MAX_AI_CHOICES) throw new DataError("invalid", `AI column "${name}" can offer at most ${MAX_AI_CHOICES} options`);
  const sourceFields = [...new Set(parsed.data.sourceFields.map((source) => assertIdentifier(source, "source field")))];
  if (sourceFields.includes(name)) throw new DataError("invalid", `AI column "${name}" cannot read itself`);
  return { question, sourceFields, ...(parsed.data.advisory ? { advisory: true } : {}) };
}

function titleCase(name: string): string {
  return name.split("_").filter(Boolean).map((part) => part[0]!.toUpperCase() + part.slice(1)).join(" ");
}

export function normalizeFieldSpec(raw: unknown): FieldSpec {
  const parsed = fieldSchema.safeParse(raw);
  if (!parsed.success) throw new DataError("invalid", `invalid field: ${formatIssues(parsed.error, "field")}`);
  const value = parsed.data;
  const name = assertIdentifier(value.name, "field name");
  const options: FieldOptions = {};
  if (value.options?.decision !== undefined) {
    // An AI column's choices come from its question, so they are set before the select check below.
    options.decision = normalizeAiColumn(name, value.kind, value.required ?? false, value.options.choices, value.options.decision);
    const derived = aiColumnChoices(options.decision.question);
    if (derived) options.choices = derived;
  } else if (value.kind === "select" || value.kind === "multi_select") {
    const choices = [...new Set(value.options?.choices ?? [])];
    if (choices.length === 0) throw new DataError("invalid", `field "${name}" of kind ${value.kind} needs options.choices`);
    options.choices = choices;
  }
  if (value.kind === "relation") {
    if (!value.options?.relationTable) throw new DataError("invalid", `field "${name}" of kind relation needs options.relationTable`);
    options.relationTable = assertIdentifier(value.options.relationTable, "relationTable");
  }
  return { name, displayName: value.displayName ?? titleCase(name), description: value.description ?? null, kind: value.kind, required: value.required ?? false, options };
}

export function columnType(kind: FieldKind): string {
  switch (kind) {
    case "text": case "long_text": case "select": case "email": case "url": return "text";
    case "integer": return "bigint";
    case "decimal": return "numeric";
    case "boolean": return "boolean";
    case "date": return "date";
    case "datetime": return "timestamptz";
    case "json": return "jsonb";
    case "multi_select": return "text[]";
    case "relation": return "uuid";
  }
}

export function choicesConstraintName(table: string, field: string): string {
  return `${table}_${field}_choices`.slice(0, 63);
}

export function choicesConstraint(spec: FieldSpec, table: string): string | null {
  if (!spec.options.choices) return null;
  const literals = spec.options.choices.map(quoteLiteral).join(", ");
  const column = quoteIdent(spec.name);
  const body = spec.kind === "multi_select" ? `${column} <@ ARRAY[${literals}]::text[]` : `${column} IN (${literals})`;
  return `CONSTRAINT ${quoteIdent(choicesConstraintName(table, spec.name))} CHECK (${body})`;
}

export function columnDefinition(spec: FieldSpec, table: string): string {
  const parts = [quoteIdent(spec.name), columnType(spec.kind)];
  if (spec.required) parts.push("NOT NULL");
  const constraint = choicesConstraint(spec, table);
  if (constraint) parts.push(constraint);
  if (spec.kind === "relation" && spec.options.relationTable) parts.push(`REFERENCES ${quoteIdent(spec.options.relationTable)} ("id") ON DELETE SET NULL`);
  return parts.join(" ");
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * An integer cell's column is a bigint, -2^63 to 2^63 - 1. node-pg sends a number as its
 * `toString()`, and every whole number below 2^63 in magnitude prints inside that range; -2^63
 * itself prints as -9223372036854776000, one past the bottom, so it is left out with the rest.
 */
function inBigintRange(n: number): boolean {
  return Math.abs(n) < 2 ** 63;
}

export function coerceValue(spec: FieldSpec, value: unknown): unknown {
  if (value === null || value === undefined || value === "") {
    if (spec.required) throw new DataError("invalid", `field "${spec.name}" is required`);
    return null;
  }
  const fail = (expected: string): never => { throw new DataError("invalid", `field "${spec.name}" expects ${expected}`); };
  switch (spec.kind) {
    case "text": case "long_text":
      if (typeof value === "string") return value;
      if (typeof value === "number" || typeof value === "boolean") return String(value);
      return fail("text");
    case "integer": {
      if (typeof value === "number") {
        if (!Number.isInteger(value)) return fail("an integer");
        return inBigintRange(value) ? value : fail("an integer within the 64-bit range");
      }
      if (typeof value === "string" && value.trim().length > 0) {
        const n = Number(value.trim());
        if (!Number.isInteger(n)) return fail("an integer");
        return inBigintRange(n) ? n : fail("an integer within the 64-bit range");
      }
      return fail("an integer");
    }
    case "decimal": {
      if (typeof value === "number") {
        return Number.isFinite(value) ? value : fail("a number");
      }
      if (typeof value === "string" && value.trim().length > 0) {
        const n = Number(value.trim());
        return Number.isFinite(n) ? n : fail("a number");
      }
      return fail("a number");
    }
    case "boolean":
      if (typeof value === "boolean") return value;
      if (value === "true" || value === "false") return value === "true";
      return fail("a boolean");
    case "date": {
      // Date.parse rolls a day the month does not have over ("2025-02-30" is 2 March), so the date
      // must read back as itself; Postgres would refuse it.
      const ms = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : Number.NaN;
      return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value ? value : fail("a date formatted YYYY-MM-DD");
    }
    case "datetime": {
      const ms = typeof value === "string" || typeof value === "number" ? Date.parse(String(value)) : Number.NaN;
      return Number.isNaN(ms) ? fail("an ISO 8601 timestamp") : new Date(ms).toISOString();
    }
    case "json": return value;
    case "select":
      return typeof value === "string" && spec.options.choices?.includes(value) ? value : fail(`one of ${spec.options.choices?.join(", ")}`);
    case "multi_select":
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && spec.options.choices?.includes(item))) return fail(`an array with values from ${spec.options.choices?.join(", ")}`);
      return value;
    case "relation":
      return typeof value === "string" && UUID_RE.test(value) ? value.toLowerCase() : fail("a record id (uuid)");
    case "email":
      return typeof value === "string" && EMAIL_RE.test(value) ? value.trim() : fail("an email address");
    case "url":
      if (typeof value !== "string") return fail("a URL");
      try { return new URL(value).toString(); } catch { return fail("a URL"); }
  }
}
