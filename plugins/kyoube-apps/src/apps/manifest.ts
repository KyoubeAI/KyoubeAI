import { z } from "zod";
import { boundedRecord } from "../bounded-record.js";
import { DataError } from "../data/errors.js";
import { assertIdentifier } from "../data/identifiers.js";
import { canonical, questionKeySchema, questionsSchema, type Question } from "../decisions/contract.js";
import { formatIssues } from "../zod-issues.js";
import { APP_SLUG_RE, CONNECTION_NAME_RE, isSiteCovered, MAX_TASK_INPUT_TEXT, MAX_TASK_INPUTS, TASK_KEY_RE } from "./bridge-rules.js";
import { CATEGORY_IN_MANIFEST } from "./category.js";

export const MAX_APP_SOURCE_BYTES = 2 * 1024 * 1024;
/** Version notes are a short human record of a change, not a place to park text; every entry point caps them here. */
export const MAX_APP_NOTES = 2000;

/** Only `page` exists; a version that says it more than once is still accepted. */
const MAX_SURFACES = 10;
/** How many decision sets one app may declare, and how many fields one set may send. */
export const MAX_DECISION_SETS = 10;
export const MAX_DECISION_FIELDS = 20;
/** How many external API connections one app may declare. */
export const MAX_APP_CONNECTIONS = 10;
/** How many sites one app may name in `links` (docs/apps.md, "Opening links"). */
export const MAX_APP_LINKS = 20;
/**
 * One entry of `links`: `*`, a host name, or `*.` before a name of two labels or more (so `*.com` is
 * not a way to write "nearly any site"). No protocol, port or path. ASCII only, so a name in another
 * script is written in its `xn--` form, which is what a browser compares. Any case; stored lower case.
 */
const LINK_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const LINK_SITE_RE = new RegExp(`^(?:\\*|\\*\\.${LINK_LABEL}(?:\\.${LINK_LABEL})+|${LINK_LABEL}(?:\\.${LINK_LABEL})*)$`, "i");
const MAX_HOST_NAME = 253;
/** Task templates an app may hand to agents (docs/app-tasks.md): how many and how large; how a key or input name is spelled, and how many inputs one takes, are in bridge-rules.ts. */
export const MAX_TASK_TEMPLATES = 10;
export const MAX_TASK_FIELDS = 20;
export const MAX_TASK_INSTRUCTIONS = 4000;
export const MAX_TASK_TITLE = 200;

/**
 * One named set of typed questions an app may ask (docs/decisions.md). It is tied to one table the
 * manifest declares and the fields it may send: the worker builds the state from those fields and
 * nothing else, so an app can never send free text of its own or rewrite its questions at run time.
 */
export interface AppDecisionSet {
  table: string;
  fields: string[];
  /** Every answer is `review`: the set can only ever suggest. */
  advisory: boolean;
  questions: Record<string, Question>;
}

export type TaskInput =
  | { type: "choice"; options: string[] }
  | { type: "number"; min: number | null; max: number | null }
  | { type: "text"; maxLength: number };

/**
 * One named task an app may hand to an agent (docs/app-tasks.md). The agent, the wording and the
 * data it may see are all fixed here, so a person confirms them at publish and the app can only
 * fill the declared placeholders at run time.
 */
export interface AppTaskTemplate {
  /** The agent's name as written. */
  agent: string;
  /** Unfilled: may hold `{{row.<field>}}` and `{{input.<name>}}`. */
  title: string;
  /** Unfilled, like the title. */
  instructions: string;
  table: string | null;
  /** The row fields the task may see; [] when `table` is null. */
  fields: string[];
  inputs: Record<string, TaskInput>;
  /** Fields the agent is asked to change; a subset of `fields`. */
  writes: string[];
}

export interface AppManifest {
  name: string;
  slug: string;
  description: string | null;
  icon: string | null;
  tables: Array<{ name: string; access: "read" | "readwrite" }>;
  surfaces: Array<"page">;
  /** Present only when the manifest declares at least one decision set. */
  decisions?: Record<string, AppDecisionSet>;
  /** Present only when the manifest declares at least one connection (docs/connections.md). */
  connections?: Array<{ name: string; access: "read" | "read-write" }>;
  /** Present only when the manifest names at least one site the app opens without asking (docs/apps.md, "Opening links"). */
  links?: string[];
  /** Present only when the manifest declares at least one task template. */
  tasks?: Record<string, AppTaskTemplate>;
}

const taskInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("choice"), options: z.array(z.string().min(1).max(100)).min(1).max(20) }).strict(),
  z.object({ type: z.literal("number"), min: z.number().finite().optional(), max: z.number().finite().optional() }).strict(),
  z.object({ type: z.literal("text"), maxLength: z.number().int().min(1).max(MAX_TASK_INPUT_TEXT).optional() }).strict(),
]);

/**
 * The one description of a manifest's shape. `validateAppManifest` below is
 * still the authority (it also normalises and rejects duplicate or non-
 * identifier table names), but the tools and the REST routes reuse this schema
 * so an agent's declared parameters and a request body are checked — and, for
 * a tool, *documented* as JSON Schema — against exactly what is accepted here.
 */
export const APP_MANIFEST_SCHEMA = z.object({
  name: z.string().trim().min(1).max(120),
  slug: z.string().regex(APP_SLUG_RE, "slug must match ^[a-z][a-z0-9-]{1,48}$"),
  description: z.string().max(2000).nullable().optional(),
  icon: z.string().max(16).nullable().optional(),
  // .strict() on both this object and the table-entry object below: an unknown
  // key (a typo, or a field from a future manifest version) must be rejected
  // rather than silently dropped.
  tables: z.array(z.object({ name: z.string(), access: z.enum(["read", "readwrite"]).optional() }).strict()).max(50),
  surfaces: z.array(z.enum(["page"])).max(MAX_SURFACES).optional(),
  decisions: boundedRecord(questionKeySchema, z.object({
    table: z.string(),
    fields: z.array(z.string()).min(1).max(MAX_DECISION_FIELDS),
    advisory: z.boolean().optional(),
    questions: questionsSchema,
  }).strict(), MAX_DECISION_SETS, `at most ${MAX_DECISION_SETS} decision sets`)
    .optional()
    .describe("named sets of typed questions (docs/decisions.md): each names one declared table, the fields it may send, and its questions"),
  connections: z.array(z.object({ name: z.string().regex(CONNECTION_NAME_RE), access: z.enum(["read", "read-write"]).optional() }).strict())
    .max(MAX_APP_CONNECTIONS).optional()
    .describe("external API connections the app calls (docs/connections.md); a person confirms them at publish"),
  links: z.array(z.string()).max(MAX_APP_LINKS).optional()
    .describe("sites the app opens in a new tab without asking (docs/apps.md): host names, *.example.com for subdomains, or * for any site; no protocol, port or path; a person confirms new ones at publish"),
  tasks: boundedRecord(z.string().regex(TASK_KEY_RE), z.object({
    agent: z.string().trim().min(1).max(120),
    title: z.string().trim().min(1).max(MAX_TASK_TITLE),
    instructions: z.string().trim().min(1).max(MAX_TASK_INSTRUCTIONS),
    table: z.string().optional(),
    fields: z.array(z.string()).min(1).max(MAX_TASK_FIELDS).optional(),
    inputs: boundedRecord(z.string().regex(TASK_KEY_RE), taskInputSchema, MAX_TASK_INPUTS, `at most ${MAX_TASK_INPUTS} inputs`).optional(),
    writes: z.array(z.string()).max(MAX_TASK_FIELDS).optional(),
  }).strict(), MAX_TASK_TEMPLATES, `at most ${MAX_TASK_TEMPLATES} task templates`)
    .optional()
    .describe("named task templates an app may hand to an agent (docs/app-tasks.md); a person confirms them at publish"),
}, {
  // The category belongs to the app, not to a version (docs/apps.md), so an agent that guesses it
  // goes here is told where it does go. Every other issue keeps zod's own text.
  error: (issue) => (issue.code === "unrecognized_keys" && issue.keys.includes("category") ? CATEGORY_IN_MANIFEST : undefined),
}).strict();

export function validateAppManifest(raw: unknown): AppManifest {
  const parsed = APP_MANIFEST_SCHEMA.safeParse(raw);
  if (!parsed.success) throw new DataError("invalid", `invalid app manifest: ${formatIssues(parsed.error, "manifest")}`);
  const seen = new Set<string>();
  const tables = parsed.data.tables.map((table) => {
    const name = assertIdentifier(table.name, "app table");
    if (seen.has(name)) throw new DataError("invalid", `duplicate table "${name}" in app manifest`);
    seen.add(name);
    return { name, access: table.access ?? ("read" as const) };
  });
  const declared = new Set(tables.map((table) => table.name));
  const decisions = normaliseDecisionSets(parsed.data.decisions, declared);
  const tasks = normaliseTaskTemplates(parsed.data.tasks, declared);
  const connSeen = new Set<string>();
  const connections = (parsed.data.connections ?? []).map((entry) => {
    if (connSeen.has(entry.name)) throw new DataError("invalid", `duplicate connection "${entry.name}" in app manifest`);
    connSeen.add(entry.name);
    return { name: entry.name, access: entry.access ?? ("read" as const) };
  });
  const links: string[] = [];
  for (const entry of parsed.data.links ?? []) {
    if (!LINK_SITE_RE.test(entry) || entry.replace(/^\*\./, "").length > MAX_HOST_NAME) {
      throw new DataError("invalid", `invalid app manifest: links entry "${entry.slice(0, 80)}" must be a host name, *.example.com or *, with no protocol, port or path`);
    }
    const site = entry.toLowerCase();
    if (links.includes(site)) throw new DataError("invalid", `duplicate link "${site}" in app manifest`);
    links.push(site);
  }
  return {
    name: parsed.data.name, slug: parsed.data.slug, description: parsed.data.description ?? null, icon: parsed.data.icon ?? null,
    tables, surfaces: parsed.data.surfaces?.length ? parsed.data.surfaces : ["page"],
    ...(decisions ? { decisions } : {}),
    ...(connections.length > 0 ? { connections } : {}),
    ...(links.length > 0 ? { links } : {}),
    ...(tasks ? { tasks } : {}),
  };
}

function normaliseDecisionSets(
  raw: Record<string, { table: string; fields: string[]; advisory?: boolean; questions: Record<string, Question> }> | undefined,
  declared: ReadonlySet<string>,
): Record<string, AppDecisionSet> | null {
  if (!raw || Object.keys(raw).length === 0) return null;
  const sets: Record<string, AppDecisionSet> = {};
  for (const [key, set] of Object.entries(raw)) {
    const table = assertIdentifier(set.table, `decision set "${key}" table`);
    if (!declared.has(table)) throw new DataError("invalid", `decision set "${key}" uses table "${table}", which the manifest does not declare`);
    const seen = new Set<string>();
    const fields = set.fields.map((name) => {
      const field = assertIdentifier(name, `decision set "${key}" field`);
      if (seen.has(field)) throw new DataError("invalid", `decision set "${key}" names field "${field}" twice`);
      seen.add(field);
      return field;
    });
    sets[key] = { table, fields, advisory: set.advisory ?? false, questions: set.questions };
  }
  return sets;
}

/**
 * Whether publishing `target` over `current` adds or changes what an app sends. A version with no
 * decision sets never counts — removing sets only ever narrows what leaves the server.
 */
export function decisionSetsChanged(current: AppManifest | null, target: AppManifest): boolean {
  const next = target.decisions ?? {};
  if (Object.keys(next).length === 0) return false;
  return JSON.stringify(canonical(current?.decisions ?? {})) !== JSON.stringify(canonical(next));
}

type RawTaskInput = z.infer<typeof taskInputSchema>;
interface RawTaskTemplate {
  agent: string; title: string; instructions: string; table?: string; fields?: string[];
  inputs?: Record<string, RawTaskInput>; writes?: string[];
}

/** Every `{{…}}` in a string; the validator and the filler both read placeholders through this. */
export function placeholdersIn(text: string): Array<{ kind: "row" | "input" | "other"; name: string; raw: string }> {
  return [...text.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map((match) => {
    const inner = match[1] ?? "";
    const row = /^row\.([a-z][a-z0-9_]*)$/.exec(inner);
    if (row) return { kind: "row" as const, name: row[1]!, raw: match[0] };
    const input = /^input\.([a-z][a-z0-9_]*)$/.exec(inner);
    if (input) return { kind: "input" as const, name: input[1]!, raw: match[0] };
    return { kind: "other" as const, name: inner, raw: match[0] };
  });
}

function normaliseTaskTemplates(raw: Record<string, RawTaskTemplate> | undefined, declared: ReadonlySet<string>): Record<string, AppTaskTemplate> | null {
  if (!raw || Object.keys(raw).length === 0) return null;
  const tasks: Record<string, AppTaskTemplate> = {};
  for (const [key, t] of Object.entries(raw)) {
    const label = `task "${key}"`;
    let table: string | null = null;
    if (t.table !== undefined) {
      table = assertIdentifier(t.table, `${label} table`);
      if (!declared.has(table)) throw new DataError("invalid", `${label} uses table "${table}", which the manifest does not declare`);
      if (!t.fields) throw new DataError("invalid", `${label} needs fields, since it names a table`);
    } else if (t.fields) {
      throw new DataError("invalid", `${label} names fields but no table`);
    }
    const fields: string[] = [];
    for (const name of t.fields ?? []) {
      const field = assertIdentifier(name, `${label} field`);
      if (fields.includes(field)) throw new DataError("invalid", `${label} names field "${field}" twice`);
      fields.push(field);
    }
    const inputs: Record<string, TaskInput> = {};
    const inputEntries = Object.entries(t.inputs ?? {});
    if (inputEntries.length > MAX_TASK_INPUTS) throw new DataError("invalid", `${label} takes at most ${MAX_TASK_INPUTS} inputs`);
    for (const [name, input] of inputEntries) {
      if (input.type === "choice") inputs[name] = { type: "choice", options: input.options };
      else if (input.type === "text") inputs[name] = { type: "text", maxLength: input.maxLength ?? MAX_TASK_INPUT_TEXT };
      else {
        const min = input.min ?? null;
        const max = input.max ?? null;
        if (min !== null && max !== null && min > max) throw new DataError("invalid", `${label} input "${name}" has min above max`);
        inputs[name] = { type: "number", min, max };
      }
    }
    const writes: string[] = [];
    if ((t.writes ?? []).length > 0 && table === null) throw new DataError("invalid", `${label} writes need a table`);
    for (const name of t.writes ?? []) {
      if (!fields.includes(name)) throw new DataError("invalid", `${label} writes "${name}", which is not one of its fields`);
      if (writes.includes(name)) throw new DataError("invalid", `${label} writes "${name}" twice`);
      writes.push(name);
    }
    for (const part of ["title", "instructions"] as const) {
      for (const ph of placeholdersIn(t[part])) {
        const known = ph.kind === "row" ? fields.includes(ph.name) : ph.kind === "input" ? Object.hasOwn(inputs, ph.name) : false;
        if (!known) throw new DataError("invalid", `unknown placeholder ${ph.raw} in ${label} ${part}`);
      }
    }
    tasks[key] = { agent: t.agent, title: t.title, instructions: t.instructions, table, fields, inputs, writes };
  }
  return tasks;
}

export interface TemplateChange { key: string; added: boolean; changed: boolean }

/** Per template `target` declares: `added` when the current published version lacks the key, `changed` when its canonical JSON differs. */
export function templateChanges(current: AppManifest | null, target: AppManifest): TemplateChange[] {
  const before = current?.tasks ?? {};
  return Object.entries(target.tasks ?? {}).map(([key, template]) => {
    const was = Object.hasOwn(before, key) ? before[key] : undefined;
    return { key, added: was === undefined, changed: was !== undefined && JSON.stringify(canonical(was)) !== JSON.stringify(canonical(template)) };
  });
}

/** Whether publishing `target` over `current` needs a person's confirmation for its task templates. Removal never counts. */
export function taskTemplatesChanged(current: AppManifest | null, target: AppManifest): boolean {
  return templateChanges(current, target).some((c) => c.added || c.changed);
}

export interface ConnectionChange { name: string; access: "read" | "read-write"; added: boolean; widened: boolean }

/**
 * Ruling R12, per connection `target` declares: `added` when the current published version lacks it,
 * `widened` when it goes from `read` to `read-write`. Removing or narrowing a connection never
 * counts, and neither does a reorder: those only shrink what the app can reach.
 */
export function connectionChanges(current: AppManifest | null, target: AppManifest): ConnectionChange[] {
  const before = new Map((current?.connections ?? []).map((c) => [c.name, c.access]));
  return (target.connections ?? []).map((c) => {
    const was = before.get(c.name);
    return { name: c.name, access: c.access, added: was === undefined, widened: was === "read" && c.access === "read-write" };
  });
}

/** Whether publishing `target` over `current` needs a person's confirmation for its connections. */
export function connectionsChanged(current: AppManifest | null, target: AppManifest): boolean {
  return connectionChanges(current, target).some((c) => c.added || c.widened);
}

export interface LinkChange { site: string; added: boolean }

/**
 * Per entry of `target`'s `links`: `added` when the current published version's links do not take it
 * in. Removing or narrowing (`*.example.com` to `docs.example.com`) never counts, and neither does a
 * reorder, as for connections.
 */
export function linkChanges(current: AppManifest | null, target: AppManifest): LinkChange[] {
  const before = current?.links ?? [];
  return (target.links ?? []).map((site) => ({ site, added: !isSiteCovered(site, before) }));
}

/** Whether publishing `target` over `current` needs a person's confirmation for its links. */
export function linksChanged(current: AppManifest | null, target: AppManifest): boolean {
  return linkChanges(current, target).some((c) => c.added);
}

export function assertAppSource(source: unknown): string {
  if (typeof source !== "string") throw new DataError("invalid", "app source must be a string");
  if (Buffer.byteLength(source, "utf8") > MAX_APP_SOURCE_BYTES) throw new DataError("limit", "app source must be at most 2 MiB");
  if (!/<(html|body|script)[\s>]/i.test(source)) throw new DataError("invalid", "app source must be an HTML document");
  return source;
}
