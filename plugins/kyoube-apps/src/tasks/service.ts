// Starts, follows and cancels the tasks an app hands to a company agent (docs/app-tasks.md). The task
// is a core issue created as the person using the app, after the same assignment decision the core
// makes for that person, so an app never gets an agent to do work the core would refuse its viewer.
// `app_tasks` only links the issue to the app; status and result are always read live from the issue.
import type { PolicyReader } from "@kyoube/visibility";
import type { AppTaskTemplate } from "../apps/manifest.js";
import type { AuditEntry } from "../data/audit.js";
import { DataError } from "../data/errors.js";
import { levelAllows, type AccessLevel, type DataActor } from "../data/permissions.js";
import { isManagerRole } from "../groups/levels.js";
import type { AppTaskRow, AppTaskStore } from "./store.js";
import { buildDescription, buildTitle, isOpenStatus, mapIssueStatus, resultText, validateInputs, type AppTaskStatus, type DescriptionInput } from "./template.js";
import { createTaskVisibility, type IssueFacts, type TaskAudience, type TaskVisibility } from "./visibility.js";

/** An issue as `get` returns it: what the app is shown, and the columns need-to-know judges. */
export type TaskIssue = IssueFacts & { identifier?: string | null; status: string; assigneeAgentId?: string | null; updatedAt?: string | Date };

/** The slice of `ctx.issues` the service uses (core 2026.1005.0). */
export interface TaskIssues {
  create(input: { companyId: string; title: string; description: string; status: "todo"; assigneeAgentId: string; actor: { actorUserId: string } }): Promise<{ id: string; identifier?: string | null }>;
  get(issueId: string, companyId: string): Promise<TaskIssue | null>;
  update(issueId: string, patch: { status: "cancelled" }, companyId: string, actor: { actorUserId: string }): Promise<unknown>;
  /** Throws for a real refusal (paused agent, budget, blockers); `queued: false` is a soft skip. */
  requestWakeup(issueId: string, companyId: string, opts: { reason: string; actorUserId: string }): Promise<{ queued: boolean; runId: string | null }>;
  listComments(issueId: string, companyId: string): Promise<Array<{ body: string; authorType: string; authorAgentId?: string | null; createdAt: string | Date; deletedAt?: string | Date | null }>>;
}

export interface TaskServiceDeps {
  store: AppTaskStore;
  issues: TaskIssues;
  previewAssignment(companyId: string, userId: string, agentId: string): Promise<{ allowed: boolean; explanation: string }>;
  agent(companyId: string, agentId: string): Promise<{ id: string; name: string; status: string } | null>;
  levelFor(companyId: string, actor: DataActor): Promise<AccessLevel>;
  /** DataService.get as the viewer: a level below `read` throws DataService's own `forbidden`. */
  readRow(companyId: string, actor: DataActor, table: string, rowId: string): Promise<Record<string, unknown> | null>;
  resolveUserRole(companyId: string, userId: string, fresh: boolean): Promise<string | null>;
  taskUrl(companyId: string, issue: { id: string; identifier?: string | null }): Promise<string>;
  /**
   * The company's need-to-know policy, read from the files the plugin writes and the core reads.
   * `get` and `list` answer a restricted person only the tasks they may read (SECURITY.md,
   * Visibility, "an app's tasks are filtered by the plugin").
   */
  policy: PolicyReader;
  /** Operator log for failures that must not change the answer. Ids only, never contents. */
  log?(message: string, meta: Record<string, unknown>): void;
  now?(): number;
}

/** What `AppService` has already settled: the app is open to the viewer and the template is published. */
export interface StartContext {
  companyId: string;
  viewer: DataActor;
  app: { id: string; slug: string; name: string; version: number; versionId: string };
  templateKey: string;
  template: AppTaskTemplate;
  agentId: string;
  viewerLevel: AccessLevel;
}

export interface AppTask {
  id: string;
  template: string;
  rowId: string | null;
  status: AppTaskStatus;
  waitingReason: string | null;
  startedBy: { userId: string };
  startedAt: string;
  updatedAt: string;
  result: string | null;
  url: string;
}

export const START_PER_MINUTE = 10;
export const MAX_OPEN_PER_APP = 25;
export const LIST_LIMIT = 50;
/** Done tasks whose result text is kept (`resultFor`): four apps' full lists. At most 20,001 characters each. */
export const RESULT_MEMO_SIZE = 200;
/** How long a kept result text is used before the comments are read again. */
export const RESULT_MEMO_MS = 5 * 60_000;
/** Issues read at once by `list` and the open-task count. */
const READ_CONCURRENCY = 10;
const START_WINDOW_MS = 60_000;
const WAKE_REASON = "kyoube_app_task";
const SCHEDULING_REASON = "The agent will pick this up when the company's scheduling allows.";

const forbidden = (message: string): DataError => new DataError("forbidden", message);
const noTask = (): DataError => new DataError("not_found", "no task from this app has that id");

/**
 * The person-facing reason for a refused wake-up, which fails the start and cancels the task. The
 * core's own text can name blockers or budget details, so it is never passed on: only these fixed
 * sentences reach the app.
 */
export function waitingReasonFor(error: unknown): string {
  const message = (error instanceof Error ? error.message : typeof error === "string" ? error : "").toLowerCase();
  if (message.includes("not invokable")) return "The agent is paused or not available right now.";
  if (message.includes("budget")) return "The agent is over its budget.";
  return "The agent couldn't be started right now.";
}

function iso(value: string | Date | undefined, fallback: string): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return fallback;
}

function time(value: string | Date): number {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

/** Runs `fn` over `items` with at most `limit` in flight, keeping the order of `items`. */
async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Need-to-know could not be checked for this person just now: their company's policy or their role
 * could not be read. Decided before any task is read, so it says nothing about any task, and a
 * code `kyoube.tasks.watch` waits out (task-watch.ts), where `not_found` would end the watch.
 */
export function visibilityUndecided(): DataError {
  return new DataError("provider_unavailable", "who may see this app's tasks could not be checked just now; try again later");
}

/** What `decide` found for one row: the issue of a task the person may read, or why not. */
type Decided = { issue: TaskIssue } | "hidden" | "failed";

export class TaskService {
  private readonly visibility: TaskVisibility;
  /** Done tasks' result texts, least recently used first (see `resultFor`). */
  private readonly results = new Map<string, { text: string; readAt: number }>();

  constructor(private readonly deps: TaskServiceDeps) {
    // Roles from the 30-second cache, as every read in this plugin takes them; parents through the
    // same `ctx.issues` the tasks themselves are read with.
    this.visibility = createTaskVisibility({
      reader: deps.policy,
      resolveUserRole: (companyId, userId) => deps.resolveUserRole(companyId, userId, false),
      getIssue: (issueId, companyId) => deps.issues.get(issueId, companyId),
      log: (message, meta) => this.log(message, meta),
    });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private log(message: string, meta: Record<string, unknown>): void {
    try { this.deps.log?.(message, meta); } catch { /* the operator log is best effort */ }
  }

  /** The start checks after `AppService`'s (spec §2, steps 3–8), then create, record and wake. */
  async start(ctx: StartContext, raw: { rowId?: unknown; inputs?: unknown }): Promise<AppTask> {
    const { companyId, viewer, app, template, agentId } = ctx;
    const deps = this.deps;
    if (viewer.kind !== "user" || !viewer.id) throw forbidden("only a person using an app can start a task");
    const viewerId = viewer.id;

    // Row: read as the viewer, so a level below `read` fails with DataService's own `forbidden`.
    let row: DescriptionInput["row"] = null;
    if (template.table) {
      if (typeof raw.rowId !== "string" || raw.rowId.length === 0) throw new DataError("invalid", "this task needs a rowId");
      const values = await deps.readRow(companyId, viewer, template.table, raw.rowId);
      if (!values) throw new DataError("not_found", `no row in ${template.table} has that id`);
      row = { table: template.table, id: raw.rowId, values };
    } else if (raw.rowId !== undefined && raw.rowId !== null) {
      throw new DataError("invalid", "this task doesn't take a rowId");
    }

    if (template.writes.length > 0 && !levelAllows(ctx.viewerLevel, "write")) {
      throw forbidden("You can only read Data, so you can't ask an agent to change it.");
    }

    const inputs = validateInputs(template.inputs, raw.inputs);

    const agent = await deps.agent(companyId, agentId);
    if (!agent || agent.status === "terminated" || agent.status === "pending_approval") {
      throw new DataError("disabled", `This app's agent '${template.agent}' no longer exists. Ask a person to republish it.`);
    }
    // The core moves a waiting task for a paused agent to `blocked` within a minute and nothing brings
    // it back on resume, so it is refused here rather than created to strand.
    if (agent.status === "paused") throw new DataError("disabled", `${agent.name} is paused. Try again when it has been resumed.`);
    if (template.writes.length > 0 && !levelAllows(await deps.levelFor(companyId, { kind: "agent", id: agentId }), "write")) {
      throw forbidden(`Ask an admin to give ${agent.name} write access to Data.`);
    }

    // The core's own decision for this person and agent: a group's "can't assign" rule holds here too.
    const preview = await deps.previewAssignment(companyId, viewerId, agentId);
    if (!preview.allowed) throw forbidden(preview.explanation || `You can't assign work to ${agent.name}.`);

    if (await deps.store.countStartedSince(companyId, app.id, viewerId, this.now() - START_WINDOW_MS) >= START_PER_MINUTE) {
      throw new DataError("limit", `at most ${START_PER_MINUTE} tasks a minute from this app`);
    }
    if (await this.openCount(companyId, app.id) >= MAX_OPEN_PER_APP) {
      throw new DataError("limit", `this app already has ${MAX_OPEN_PER_APP} open tasks`);
    }

    const described: DescriptionInput = { template, templateKey: ctx.templateKey, app: { slug: app.slug, version: app.version }, row, inputs };
    const issue = await deps.issues.create({
      companyId,
      title: buildTitle(described),
      description: buildDescription(described),
      status: "todo",
      assigneeAgentId: agentId,
      actor: { actorUserId: viewerId },
    });

    let inserted: AppTaskRow;
    try {
      inserted = await deps.store.insert(
        {
          issueId: issue.id, companyId, appId: app.id, appSlug: app.slug, appVersion: app.version,
          template: ctx.templateKey, agentId, tableName: template.table, rowId: row?.id ?? null, startedBy: viewerId,
        },
        this.audit("app_task_start", companyId, viewer, app, ctx.templateKey, agentId, issue.id, template.table),
      );
    } catch (error) {
      // Review Focus 3: no link, no task. The issue is cancelled before anything wakes the agent.
      try {
        await deps.issues.update(issue.id, { status: "cancelled" }, companyId, { actorUserId: viewerId });
      } catch (cancelError) {
        this.log("app task issue not cancelled after its row failed", { companyId, appId: app.id, issueId: issue.id, error: String(cancelError) });
      }
      throw error;
    }

    // Only now that the row has committed may the agent see the task. A refused wake-up (a budget
    // block, a pause since the check above) cancels it: the core would strand it as `blocked`.
    let woken: { queued: boolean };
    try {
      woken = await deps.issues.requestWakeup(issue.id, companyId, { reason: WAKE_REASON, actorUserId: viewerId });
    } catch (error) {
      await this.cancelRefused(inserted, viewer, app);
      throw new DataError("disabled", `${waitingReasonFor(error)} The task was cancelled; try again later.`);
    }
    // A soft skip: the core's own scheduling picks the task up later, so it waits with that reason.
    const waitingReason = woken.queued ? null : SCHEDULING_REASON;
    if (waitingReason !== null) await this.setReason(inserted, waitingReason);
    return {
      id: issue.id, template: ctx.templateKey, rowId: inserted.rowId, status: "waiting", waitingReason,
      startedBy: { userId: viewerId }, startedAt: inserted.startedAt, updatedAt: inserted.startedAt,
      result: null, url: await deps.taskUrl(companyId, issue),
    };
  }

  /**
   * One task this app started, for `viewer`. A task a restricted person may not read, or whose
   * reading could not be decided, is the same `not_found` as an id no task has; when their policy or
   * role cannot be read at all, every id is the same `visibilityUndecided()`, before any is looked up.
   */
  async get(companyId: string, viewer: DataActor, appId: string, issueId: string): Promise<AppTask> {
    const audience = await this.visibility.audience(companyId, viewer);
    if (audience.sees === "undecided") throw visibilityUndecided();
    if (audience.sees === "none") throw noTask();
    const row = await this.deps.store.get(companyId, appId, issueId);
    if (!row) throw noTask();
    let task: AppTask | null;
    if (audience.sees === "all") {
      task = await this.load(row);
    } else {
      const decided = await this.decide(row, audience);
      task = typeof decided === "object" ? await this.build(row, decided.issue) : null;
    }
    if (!task) throw noTask();
    return task;
  }

  /**
   * The app's newest tasks, at most LIST_LIMIT; for a restricted person, the newest they may read,
   * and `visibilityUndecided()` when their policy or role cannot be read.
   */
  async list(companyId: string, viewer: DataActor, appId: string, filter: { template?: string; rowId?: string }): Promise<AppTask[]> {
    const audience = await this.visibility.audience(companyId, viewer);
    if (audience.sees === "undecided") throw visibilityUndecided();
    if (audience.sees === "none") return [];
    if (audience.sees === "involved") return this.listReadable(companyId, appId, filter, audience);
    const rows = await this.deps.store.list(companyId, appId, { template: filter.template, rowId: filter.rowId, limit: LIST_LIMIT });
    const tasks = await mapLimited(rows, READ_CONCURRENCY, (row) => this.load(row));
    return tasks.filter((task): task is AppTask => task !== null);
  }

  /**
   * The newest LIST_LIMIT tasks of the app that a restricted person may read, as a function of
   * those tasks alone, closing the three ways a filtered page leaks what it hides
   * (`filterSearchResults` in packages/visibility): the candidates are every task of the app that
   * matches the filter, read in one query, never a page cut before the filter; the answer carries
   * no count, total or "more" of its own, so its length is the readable tasks'; and nothing falls
   * back to the unfiltered list. Rows are decided newest first, READ_CONCURRENCY at a time, until
   * LIST_LIMIT readable ones are found: a restricted person's list of an app with N matching tasks
   * reads up to N issues (and their parents, each once), where everyone else's reads at most
   * LIST_LIMIT. A task whose decision fails before the last kept one answers the list with nothing;
   * a failure after it cannot change the answer and is not looked at.
   */
  private async listReadable(companyId: string, appId: string, filter: { template?: string; rowId?: string }, audience: Extract<TaskAudience, { sees: "involved" }>): Promise<AppTask[]> {
    const rows = await this.deps.store.list(companyId, appId, { template: filter.template, rowId: filter.rowId, limit: null });
    const kept: Array<{ row: AppTaskRow; issue: TaskIssue }> = [];
    for (let start = 0; start < rows.length && kept.length < LIST_LIMIT; start += READ_CONCURRENCY) {
      const batch = rows.slice(start, start + READ_CONCURRENCY);
      const decided = await mapLimited(batch, READ_CONCURRENCY, (row) => this.decide(row, audience));
      for (const [index, outcome] of decided.entries()) {
        if (outcome === "failed") return [];
        if (outcome !== "hidden") kept.push({ row: batch[index]!, issue: outcome.issue });
        if (kept.length === LIST_LIMIT) break;
      }
    }
    return mapLimited(kept, READ_CONCURRENCY, ({ row, issue }) => this.build(row, issue));
  }

  /**
   * Whether a restricted person may read one row's task, from its issue as the host returns it now:
   * the issue the answer is then built from, so the decision and the content come from one read.
   * An issue the core no longer returns is hidden, as it is from everyone. Never rejects.
   */
  private async decide(row: AppTaskRow, audience: Extract<TaskAudience, { sees: "involved" }>): Promise<Decided> {
    try {
      const issue = await this.deps.issues.get(row.issueId, row.companyId);
      if (!issue) return "hidden";
      return (await audience.readable(issue)) ? { issue } : "hidden";
    } catch (error) {
      this.log("app task visibility not decided; the task is held back", { companyId: row.companyId, appId: row.appId, issueId: row.issueId, error: String(error) });
      return "failed";
    }
  }

  /**
   * Whether `viewer` may read this row's task, as `get` decides it; anything that cannot be decided
   * is no. Never rejects.
   */
  private async readableBy(companyId: string, viewer: DataActor, row: AppTaskRow): Promise<boolean> {
    const audience = await this.visibility.audience(companyId, viewer);
    if (audience.sees === "all") return true;
    if (audience.sees !== "involved") return false;
    return typeof (await this.decide(row, audience)) === "object";
  }

  async cancel(companyId: string, actor: DataActor, app: { id: string; slug: string; version: number }, issueId: string): Promise<AppTask & { runMayContinue: boolean }> {
    if (actor.kind !== "user" || !actor.id) throw forbidden("only a person using an app can cancel a task");
    const actorId = actor.id;
    const row = await this.deps.store.get(companyId, app.id, issueId);
    if (!row) throw noTask();
    if (actorId !== row.startedBy) {
      // Someone else's task: refused for what it is only when they may read it, so that a task
      // need-to-know hides from them answers as an id no task has, as `get` does. That holds when
      // the role lookup fails too; where they may read the task, that failure is answered as before.
      let manager: boolean;
      try {
        manager = isManagerRole(await this.deps.resolveUserRole(companyId, actorId, true));
      } catch (error) {
        if (await this.readableBy(companyId, actor, row)) throw error;
        throw noTask();
      }
      if (!manager) {
        if (await this.readableBy(companyId, actor, row)) throw forbidden("only the person who started this task or a company admin can cancel it");
        throw noTask();
      }
    }
    const issue = await this.deps.issues.get(row.issueId, row.companyId);
    if (!issue) throw noTask();
    const previous = mapIssueStatus(issue.status);
    if (!isOpenStatus(previous)) {
      await this.close(row);
      throw new DataError("conflict", `this task is already ${previous}`);
    }
    await this.deps.issues.update(row.issueId, { status: "cancelled" }, row.companyId, { actorUserId: actorId });
    await this.deps.store.recordAudit(this.audit("app_task_cancel", row.companyId, actor, app, row.template, row.agentId, row.issueId, row.tableName));
    await this.close(row);
    return {
      ...this.shape(row, issue, "cancelled", null, null, await this.deps.taskUrl(row.companyId, issue)),
      updatedAt: new Date(this.now()).toISOString(),
      runMayContinue: previous === "working",
    };
  }

  /** The audit row for a start or cancel: ids only, never row values, inputs or the filled text. */
  private audit(operation: "app_task_start" | "app_task_cancel", companyId: string, actor: DataActor, app: { id: string; slug: string; version: number }, template: string, agentId: string, issueId: string, table: string | null, extra: Record<string, unknown> = {}): AuditEntry {
    return {
      companyId, actor, operation, table,
      details: { app: app.slug, appId: app.id, version: app.version, template, agentId, issueId, via: `app@${app.slug}@${app.version}`, ...extra },
    };
  }

  /**
   * Cancels a just-started task whose wake-up the core refused, as the viewer, and records that
   * cancel. Never throws: the start fails either way. When the cancel itself fails the task stays
   * open (and counted), and only the operator log says so.
   */
  private async cancelRefused(row: AppTaskRow, viewer: DataActor, app: { id: string; slug: string; version: number }): Promise<void> {
    try {
      await this.deps.issues.update(row.issueId, { status: "cancelled" }, row.companyId, { actorUserId: row.startedBy });
    } catch (error) {
      this.log("app task issue not cancelled after its wake-up was refused", { companyId: row.companyId, appId: row.appId, issueId: row.issueId, error: String(error) });
      return;
    }
    await this.close(row);
    try {
      await this.deps.store.recordAudit(this.audit("app_task_cancel", row.companyId, viewer, app, row.template, row.agentId, row.issueId, row.tableName, { reason: "wake_refused" }));
    } catch (error) {
      this.log("app task cancel not audited after its wake-up was refused", { companyId: row.companyId, appId: row.appId, issueId: row.issueId, error: String(error) });
    }
  }

  /**
   * Counts the app's open tasks from the issues themselves, caching the closed ones as closed. A task
   * whose issue the core no longer returns is closed too: left open, every later count would ask for
   * it again, for good.
   */
  private async openCount(companyId: string, appId: string): Promise<number> {
    const rows = await this.deps.store.openRows(companyId, appId);
    const open = await mapLimited(rows, READ_CONCURRENCY, async (row) => {
      const issue = await this.deps.issues.get(row.issueId, row.companyId);
      if (!issue) {
        await this.close(row);
        return false;
      }
      if (isOpenStatus(mapIssueStatus(issue.status))) return true;
      await this.close(row);
      return false;
    });
    return open.filter(Boolean).length;
  }

  private async close(row: AppTaskRow): Promise<void> {
    if (row.closed) return;
    try {
      // Keyed by issue id only; `row` came from a company- and app-scoped read.
      await this.deps.store.markClosed(row.issueId);
    } catch (error) {
      this.log("app task not marked closed", { companyId: row.companyId, appId: row.appId, issueId: row.issueId, error: String(error) });
    }
  }

  private async setReason(row: AppTaskRow, reason: string | null): Promise<void> {
    try {
      await this.deps.store.setWaitingReason(row.issueId, reason);
    } catch (error) {
      this.log("app task waiting reason not recorded", { companyId: row.companyId, appId: row.appId, issueId: row.issueId, error: String(error) });
    }
  }

  /** A task as the app sees it, or null when the core no longer returns its issue. */
  private async load(row: AppTaskRow): Promise<AppTask | null> {
    const issue = await this.deps.issues.get(row.issueId, row.companyId);
    if (!issue) return null;
    return this.build(row, issue);
  }

  /** A task as the app sees it, from its issue as just read. */
  private async build(row: AppTaskRow, issue: TaskIssue): Promise<AppTask> {
    const status = mapIssueStatus(issue.status);
    const result = status === "done" || status === "needs_review" ? await this.resultFor(row, issue, status) : null;
    if (!isOpenStatus(status)) await this.close(row);
    return this.shape(row, issue, status, status === "waiting" ? row.waitingReason : null, result, await this.deps.taskUrl(row.companyId, issue));
  }

  /**
   * The newest live reply of the task's agent, as its result. Only `build` asks, so only for a task
   * the caller has already been allowed to read; and the text is the same for everyone who may.
   *
   * A done task's text is kept, for at most RESULT_MEMO_MS after it was read and for the
   * RESULT_MEMO_SIZE done tasks read most recently, keyed by company, issue, agent and the issue's
   * `updatedAt` exactly as the host gave it. In core 2026.1117.0 the issue service's add, remove
   * and delete of a comment each move `updatedAt`, so a new or changed reply is a new key. The
   * core's fast replies insert an agent comment without moving it, but refuse a done or cancelled
   * issue under the same row lock, so they never add to a task kept here.
   *
   * What a kept text can still show for up to RESULT_MEMO_MS after it stopped being true, to the
   * people who may read the task:
   * - a reply removed by the core's permanent deletion of an agent, which deletes that agent's
   *   comments and leaves the issue's `updatedAt` as it was;
   * - what the host does to a body each time it reads it: the instance setting "censor username in
   *   logs" (a text kept before an admin turns it on still shows the server's username and home
   *   path, and one kept before it is turned off still shows them censored), and the rewrite of a
   *   legacy "transcript withheld" reply from its run's stored result;
   * - a second change of the issue in the same millisecond as the one before it.
   * This plugin cannot see that setting or those runs, so the time limit is the bound. A task in
   * review can still change and is read every time; so is a done task with no reply yet.
   */
  private async resultFor(row: AppTaskRow, issue: TaskIssue, status: "done" | "needs_review"): Promise<string | null> {
    const updatedAt = issue.updatedAt instanceof Date ? issue.updatedAt.toISOString() : issue.updatedAt;
    const key = status === "done" && typeof updatedAt === "string" && updatedAt !== ""
      ? JSON.stringify([row.companyId, row.issueId, row.agentId, updatedAt])
      : null;
    if (key !== null) {
      const kept = this.results.get(key);
      if (kept) {
        this.results.delete(key);
        if (this.now() - kept.readAt < RESULT_MEMO_MS) {
          this.results.set(key, kept);
          return kept.text;
        }
      }
    }
    const replies = (await this.deps.issues.listComments(row.issueId, row.companyId))
      .filter((c) => c.authorType === "agent" && c.authorAgentId === row.agentId && !c.deletedAt)
      .sort((a, b) => time(b.createdAt) - time(a.createdAt));
    const text = resultText(replies[0]?.body);
    if (key !== null && text !== null) {
      this.results.set(key, { text, readAt: this.now() });
      if (this.results.size > RESULT_MEMO_SIZE) this.results.delete(this.results.keys().next().value!);
    }
    return text;
  }

  private shape(row: AppTaskRow, issue: { updatedAt?: string | Date }, status: AppTaskStatus, waitingReason: string | null, result: string | null, url: string): AppTask {
    return {
      id: row.issueId, template: row.template, rowId: row.rowId, status, waitingReason,
      startedBy: { userId: row.startedBy }, startedAt: row.startedAt, updatedAt: iso(issue.updatedAt, row.startedAt),
      result, url,
    };
  }
}
