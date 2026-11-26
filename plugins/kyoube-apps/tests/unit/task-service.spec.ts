import { describe, expect, it, vi } from "vitest";
import { compileCompanyPolicy, type PolicyReader, type PolicyState } from "@kyoube/visibility";
import type { AppTaskTemplate } from "../../src/apps/manifest.js";
import type { AuditEntry } from "../../src/data/audit.js";
import { DataError } from "../../src/data/errors.js";
import type { AccessLevel, DataActor } from "../../src/data/permissions.js";
import {
  LIST_LIMIT, MAX_OPEN_PER_APP, RESULT_MEMO_MS, RESULT_MEMO_SIZE, START_PER_MINUTE, TaskService, visibilityUndecided, waitingReasonFor,
  type StartContext, type TaskIssues, type TaskServiceDeps,
} from "../../src/tasks/service.js";
import type { AppTaskRow, AppTaskStore } from "../../src/tasks/store.js";

const C = "11111111-1111-4111-8111-111111111111";
const OTHER_C = "22222222-2222-4222-8222-222222222222";
const APP = { id: "app-1", slug: "help-desk", name: "Help Desk", version: 3, versionId: "ver-3" };
const VIEWER: DataActor = { kind: "user", id: "viewer", runId: null };
const SECRET_VALUE = "SENTINEL-ROW-VALUE";
const SECRET_INPUT = "SENTINEL-INPUT";

const TEMPLATE: AppTaskTemplate = {
  agent: "Mailer",
  title: "Reply to {{row.subject}}",
  instructions: "Write a {{input.tone}} reply about {{row.subject}}.",
  table: "tickets",
  fields: ["subject", "reply"],
  inputs: { tone: { type: "text", maxLength: 50 } },
  writes: ["reply"],
};
const NO_TABLE: AppTaskTemplate = { agent: "Mailer", title: "Say hi", instructions: "Say hi.", table: null, fields: [], inputs: {}, writes: [] };

interface FakeIssue {
  id: string; identifier: string; companyId: string; status: string; assigneeAgentId: string | null; updatedAt: string; title?: string; description?: string;
  // The columns need-to-know judges, as the host's issue carries them.
  projectId?: string | null; parentId?: string | null; createdByUserId?: string | null; assigneeUserId?: string | null; responsibleUserId?: string | null; conversationUserId?: string | null;
}
interface FakeComment { body: string; authorType: string; authorAgentId?: string | null; createdAt: string; deletedAt?: string | null }

/** The policy the fake reader answers: open by default, as on an instance where need-to-know was never turned on. */
const OPEN: PolicyState = { state: "open" };

interface Options {
  levels?: Record<string, AccessLevel>;
  agents?: Record<string, { id: string; name: string; status: string } | null>;
  preview?: { allowed: boolean; explanation: string };
  rows?: Record<string, Record<string, unknown> | null>;
  readRow?: TaskServiceDeps["readRow"];
  roles?: Record<string, string>;
  wake?: (issueId: string) => Promise<{ queued: boolean; runId: string | null }>;
  insertFails?: unknown;
  updateFails?: boolean;
  setWaitingFails?: boolean;
  /** What the company's need-to-know policy reads as; an Error makes the reader throw it. */
  policy?: PolicyState | Error;
}

function setup(opts: Options = {}) {
  const clock = { t: 1_000_000_000 };
  const rows = new Map<string, AppTaskRow>();
  const audits: AuditEntry[] = [];
  const issuesById = new Map<string, FakeIssue>();
  const comments = new Map<string, FakeComment[]>();
  const calls: string[] = [];
  const logs: Array<{ message: string; meta: Record<string, unknown> }> = [];
  let next = 1;

  const store = {
    insert: vi.fn(async (row: Omit<AppTaskRow, "startedAt" | "waitingReason" | "closed">, audit: AuditEntry) => {
      calls.push("insert");
      if (opts.insertFails) throw opts.insertFails;
      const full: AppTaskRow = { ...row, startedAt: new Date(clock.t).toISOString(), waitingReason: null, closed: false };
      rows.set(row.issueId, full);
      audits.push(audit);
      return full;
    }),
    get: vi.fn(async (companyId: string, appId: string, issueId: string) => {
      const row = rows.get(issueId);
      return row && row.companyId === companyId && row.appId === appId ? { ...row } : null;
    }),
    list: vi.fn(async (companyId: string, appId: string, filter: { template?: string; rowId?: string; limit: number | null }) =>
      [...rows.values()]
        .filter((r) => r.companyId === companyId && r.appId === appId && (!filter.template || r.template === filter.template) && (!filter.rowId || r.rowId === filter.rowId))
        .reverse().slice(0, filter.limit ?? undefined).map((r) => ({ ...r }))),
    countStartedSince: vi.fn(async (companyId: string, appId: string, userId: string, sinceMs: number) =>
      [...rows.values()].filter((r) => r.companyId === companyId && r.appId === appId && r.startedBy === userId && Date.parse(r.startedAt) >= sinceMs).length),
    openRows: vi.fn(async (companyId: string, appId: string) => [...rows.values()].filter((r) => r.companyId === companyId && r.appId === appId && !r.closed).map((r) => ({ ...r }))),
    setWaitingReason: vi.fn(async (issueId: string, reason: string | null) => {
      if (opts.setWaitingFails) throw new Error("db down");
      const row = rows.get(issueId);
      if (row) row.waitingReason = reason;
    }),
    markClosed: vi.fn(async (issueId: string) => {
      const row = rows.get(issueId);
      if (row) row.closed = true;
    }),
    recordAudit: vi.fn(async (entry: AuditEntry) => { audits.push(entry); }),
  };

  const issues = {
    create: vi.fn(async (input: Parameters<TaskIssues["create"]>[0]) => {
      calls.push("create");
      const id = `issue-${next++}`;
      // As the host records a task a plugin creates for a person: they made it and answer for it.
      issuesById.set(id, {
        id, identifier: `HD-${next}`, companyId: input.companyId, status: input.status, assigneeAgentId: input.assigneeAgentId, updatedAt: new Date(clock.t).toISOString(), title: input.title, description: input.description,
        projectId: null, parentId: null, createdByUserId: input.actor.actorUserId, assigneeUserId: null, responsibleUserId: input.actor.actorUserId, conversationUserId: null,
      });
      return { id, identifier: `HD-${next}` };
    }),
    get: vi.fn(async (issueId: string, companyId: string) => {
      const issue = issuesById.get(issueId);
      return issue && issue.companyId === companyId ? { ...issue } : null;
    }),
    update: vi.fn(async (issueId: string, patch: { status: "cancelled" }) => {
      calls.push("update");
      if (opts.updateFails) throw new Error("core refused");
      const issue = issuesById.get(issueId);
      if (issue) issue.status = patch.status;
      return issue;
    }),
    requestWakeup: vi.fn(async (issueId: string) => {
      calls.push("wake");
      return opts.wake ? opts.wake(issueId) : { queued: true, runId: "run-1" };
    }),
    listComments: vi.fn(async (issueId: string, companyId: string) => {
      const issue = issuesById.get(issueId);
      if (!issue || issue.companyId !== companyId) return [];
      return [...(comments.get(issueId) ?? [])];
    }),
  };

  const levels: Record<string, AccessLevel> = { "user:viewer": "write", "agent:agent-1": "write", ...opts.levels };
  const agents = opts.agents ?? { "agent-1": { id: "agent-1", name: "Mailer Bot", status: "active" } };
  const dataRows = opts.rows ?? { r1: { id: "r1", subject: SECRET_VALUE, reply: null } };
  const policy = {
    read: vi.fn(async (_companyId: string): Promise<PolicyState> => {
      const state = opts.policy ?? OPEN;
      if (state instanceof Error) throw state;
      return state;
    }),
    anyNeedToKnow: async () => opts.policy !== undefined && !(opts.policy instanceof Error) && opts.policy.state !== "open",
    invalidate: () => {},
  };
  const deps = {
    store: store as unknown as AppTaskStore,
    issues: issues as unknown as TaskIssues,
    previewAssignment: vi.fn(async () => opts.preview ?? { allowed: true, explanation: "allowed" }),
    agent: vi.fn(async (_companyId: string, agentId: string) => (Object.hasOwn(agents, agentId) ? agents[agentId]! : null)),
    levelFor: vi.fn(async (_companyId: string, actor: DataActor) => levels[`${actor.kind}:${actor.id}`] ?? "none"),
    readRow: vi.fn(opts.readRow ?? (async (_companyId: string, _actor: DataActor, _table: string, rowId: string) => dataRows[rowId] ?? null)),
    resolveUserRole: vi.fn(async (_companyId: string, userId: string) => opts.roles?.[userId] ?? "member"),
    taskUrl: vi.fn(async (_companyId: string, issue: { id: string; identifier?: string | null }) => `/HD/issues/${issue.identifier ?? issue.id}`),
    policy: policy as PolicyReader,
    now: () => clock.t,
    log: (message: string, meta: Record<string, unknown>) => { logs.push({ message, meta }); },
  };
  const service = new TaskService(deps);
  return { service, deps, store, issues, rows, audits, issuesById, comments, calls, logs, clock, policy };
}

function ctx(over: Partial<StartContext> = {}): StartContext {
  return { companyId: C, viewer: VIEWER, app: APP, templateKey: "reply", template: TEMPLATE, agentId: "agent-1", viewerLevel: "write", ...over };
}
const RAW = { rowId: "r1", inputs: { tone: "warm" } };

async function expectCode(promise: Promise<unknown>, code: string, message?: string): Promise<DataError> {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(DataError);
  expect((error as DataError).code).toBe(code);
  if (message !== undefined) expect((error as DataError).message).toBe(`${code}: ${message}`);
  return error as DataError;
}

describe("TaskService.start refusals, in order", () => {
  it("1. refuses an agent or the system as the viewer", async () => {
    const t = setup();
    await expectCode(t.service.start(ctx({ viewer: { kind: "agent", id: "agent-1", runId: "run" } }), RAW), "forbidden", "only a person using an app can start a task");
    await expectCode(t.service.start(ctx({ viewer: { kind: "system", id: null } }), RAW), "forbidden");
    expect(t.issues.create).not.toHaveBeenCalled();
  });

  it("2. a table template needs a non-empty string rowId", async () => {
    const t = setup();
    for (const rowId of [undefined, "", 7, null]) {
      await expectCode(t.service.start(ctx(), { rowId, inputs: { tone: "warm" } }), "invalid", "this task needs a rowId");
    }
    expect(t.deps.readRow).not.toHaveBeenCalled();
    expect(t.issues.create).not.toHaveBeenCalled();
  });

  it("2. reads the row as the viewer; DataService's forbidden passes through; a missing row is not_found", async () => {
    const denied = setup({ readRow: async () => { throw new DataError("forbidden", "reading tickets requires read access (you have none)"); } });
    await expectCode(denied.service.start(ctx(), RAW), "forbidden", "reading tickets requires read access (you have none)");
    expect(denied.deps.readRow).toHaveBeenCalledWith(C, VIEWER, "tickets", "r1");
    expect(denied.issues.create).not.toHaveBeenCalled();
    const missing = setup();
    await expectCode(missing.service.start(ctx(), { rowId: "nope", inputs: { tone: "warm" } }), "not_found");
    expect(missing.issues.create).not.toHaveBeenCalled();
  });

  it("2. a template without a table refuses a rowId", async () => {
    const t = setup();
    await expectCode(t.service.start(ctx({ template: NO_TABLE }), { rowId: "r1" }), "invalid");
    expect(t.issues.create).not.toHaveBeenCalled();
  });

  it("3. writes need the viewer at write, checked after the row", async () => {
    const t = setup();
    await expectCode(t.service.start(ctx({ viewerLevel: "read" }), { inputs: { tone: "warm" } }), "invalid", "this task needs a rowId");
    await expectCode(t.service.start(ctx({ viewerLevel: "read" }), RAW), "forbidden", "You can only read Data, so you can't ask an agent to change it.");
    expect(t.issues.create).not.toHaveBeenCalled();
  });

  it("3. a read-only viewer may start a template without writes", async () => {
    const t = setup();
    const task = await t.service.start(ctx({ viewerLevel: "read", template: { ...TEMPLATE, writes: [] } }), RAW);
    expect(task.status).toBe("waiting");
  });

  it("4. inputs are validated after the writes check", async () => {
    const t = setup();
    await expectCode(t.service.start(ctx({ viewerLevel: "read" }), { rowId: "r1", inputs: {} }), "forbidden");
    await expectCode(t.service.start(ctx(), { rowId: "r1", inputs: {} }), "invalid", 'task input "tone" is required');
    await expectCode(t.service.start(ctx(), { rowId: "r1", inputs: { tone: "warm", extra: 1 } }), "invalid");
    expect(t.deps.agent).not.toHaveBeenCalled();
    expect(t.issues.create).not.toHaveBeenCalled();
  });

  it("5. a missing, terminated or pending agent is disabled, named as the template names it", async () => {
    for (const agent of [null, { id: "agent-1", name: "Mailer Bot", status: "terminated" }, { id: "agent-1", name: "Mailer Bot", status: "pending_approval" }]) {
      const t = setup({ agents: { "agent-1": agent } });
      await expectCode(t.service.start(ctx(), RAW), "disabled", "This app's agent 'Mailer' no longer exists. Ask a person to republish it.");
      expect(t.deps.previewAssignment).not.toHaveBeenCalled();
      expect(t.issues.create).not.toHaveBeenCalled();
    }
  });

  it("5. inputs are checked before the agent", async () => {
    const t = setup({ agents: {} });
    await expectCode(t.service.start(ctx(), { rowId: "r1", inputs: {} }), "invalid");
  });

  it("5. a paused agent is refused before anything is created", async () => {
    const t = setup({ agents: { "agent-1": { id: "agent-1", name: "Mailer Bot", status: "paused" } } });
    await expectCode(t.service.start(ctx(), RAW), "disabled", "Mailer Bot is paused. Try again when it has been resumed.");
    expect(t.deps.previewAssignment).not.toHaveBeenCalled();
    expect(t.issues.create).not.toHaveBeenCalled();
    expect(t.store.insert).not.toHaveBeenCalled();
  });

  it("5. writes need the agent at write", async () => {
    const t = setup({ levels: { "agent:agent-1": "read" } });
    await expectCode(t.service.start(ctx(), RAW), "forbidden", "Ask an admin to give Mailer Bot write access to Data.");
    expect(t.deps.levelFor).toHaveBeenCalledWith(C, { kind: "agent", id: "agent-1" });
    expect(t.deps.previewAssignment).not.toHaveBeenCalled();
    expect(t.issues.create).not.toHaveBeenCalled();
    const noWrites = setup({ levels: { "agent:agent-1": "none" } });
    await expect(noWrites.service.start(ctx({ template: { ...TEMPLATE, writes: [] } }), RAW)).resolves.toMatchObject({ status: "waiting" });
  });

  it("6. Review Focus 2: an assignment the core refuses is forbidden with its explanation, and nothing is created", async () => {
    const t = setup({ preview: { allowed: false, explanation: "Your group may not assign work to Mailer Bot." } });
    await expectCode(t.service.start(ctx(), RAW), "forbidden", "Your group may not assign work to Mailer Bot.");
    expect(t.deps.previewAssignment).toHaveBeenCalledWith(C, "viewer", "agent-1");
    expect(t.issues.create).not.toHaveBeenCalled();
    expect(t.store.insert).not.toHaveBeenCalled();
    expect(t.rows.size).toBe(0);
    expect(t.issues.requestWakeup).not.toHaveBeenCalled();
  });

  it("6. falls back to a plain reason when the core gives no explanation", async () => {
    const t = setup({ preview: { allowed: false, explanation: "" } });
    await expectCode(t.service.start(ctx(), RAW), "forbidden", "You can't assign work to Mailer Bot.");
  });

  it("7. assignment is checked before the limits", async () => {
    const t = setup({ preview: { allowed: false, explanation: "no" } });
    await t.service.start(ctx(), RAW).catch(() => {});
    expect(t.store.countStartedSince).not.toHaveBeenCalled();
  });
});

describe("TaskService.start limits", () => {
  it(`allows ${START_PER_MINUTE} starts a minute per viewer per app, then refuses until the minute passes`, async () => {
    const t = setup();
    for (let i = 0; i < START_PER_MINUTE; i++) {
      await t.service.start(ctx(), RAW);
      t.clock.t += 1000;
    }
    await expectCode(t.service.start(ctx(), RAW), "limit", "at most 10 tasks a minute from this app");
    expect(t.issues.create).toHaveBeenCalledTimes(10);
    expect(t.store.countStartedSince).toHaveBeenLastCalledWith(C, APP.id, "viewer", t.clock.t - 60_000);
    t.clock.t += 51_000;
    await expect(t.service.start(ctx(), RAW)).resolves.toMatchObject({ status: "waiting" });
  });

  it(`refuses at ${MAX_OPEN_PER_APP} open tasks; closed and vanished issues do not count`, async () => {
    const t = setup();
    for (let i = 0; i < MAX_OPEN_PER_APP; i++) {
      await t.service.start(ctx(), RAW);
      t.clock.t += 61_000;
    }
    await expectCode(t.service.start(ctx(), RAW), "limit", "this app already has 25 open tasks");
    expect(t.issues.create).toHaveBeenCalledTimes(25);
    t.issuesById.get("issue-1")!.status = "done";
    t.issuesById.delete("issue-2");
    await expect(t.service.start(ctx(), RAW)).resolves.toMatchObject({ status: "waiting" });
    expect(t.store.markClosed).toHaveBeenCalledWith("issue-1");
    expect(t.store.markClosed).toHaveBeenCalledWith("issue-2");
    expect(t.rows.get("issue-1")!.closed).toBe(true);
  });

  it("closes a task whose issue the core no longer returns, so later counts never ask for it again", async () => {
    const t = setup();
    await t.service.start(ctx(), RAW);
    t.clock.t += 61_000;
    t.issuesById.delete("issue-1");
    await t.service.start(ctx(), RAW);
    expect(t.store.markClosed).toHaveBeenCalledWith("issue-1");
    expect(t.rows.get("issue-1")!.closed).toBe(true);
    t.clock.t += 61_000;
    t.issues.get.mockClear();
    await t.service.start(ctx(), RAW);
    expect(t.issues.get.mock.calls.map(([issueId]) => issueId)).toEqual(["issue-2"]);
  });

  it("counts open tasks for this app only", async () => {
    const t = setup();
    for (let i = 0; i < MAX_OPEN_PER_APP; i++) {
      await t.service.start(ctx({ app: { ...APP, id: "app-2" } }), RAW);
      t.clock.t += 61_000;
    }
    await expect(t.service.start(ctx(), RAW)).resolves.toMatchObject({ status: "waiting" });
  });
});

describe("TaskService.start success", () => {
  it("creates the issue as the viewer, writes the row and audit, then wakes the agent", async () => {
    const t = setup();
    const task = await t.service.start(ctx(), RAW);
    expect(t.issues.create).toHaveBeenCalledTimes(1);
    const input = t.issues.create.mock.calls[0]![0];
    expect(Object.keys(input).sort()).toEqual(["actor", "assigneeAgentId", "companyId", "description", "status", "title"]);
    expect(input).toMatchObject({ companyId: C, status: "todo", assigneeAgentId: "agent-1", actor: { actorUserId: "viewer" }, title: `Reply to ${SECRET_VALUE}` });
    expect(input.actor).toEqual({ actorUserId: "viewer" });
    expect(input.description).toContain("## Data from the app");
    expect(input.description).toContain("Sent by the app help-desk (version 3, template reply).");
    expect(t.calls).toEqual(["create", "insert", "wake"]);
    expect(t.store.insert).toHaveBeenCalledWith(
      { issueId: "issue-1", companyId: C, appId: "app-1", appSlug: "help-desk", appVersion: 3, template: "reply", agentId: "agent-1", tableName: "tickets", rowId: "r1", startedBy: "viewer" },
      expect.anything(),
    );
    expect(t.audits).toEqual([{
      companyId: C, actor: VIEWER, operation: "app_task_start", table: "tickets",
      details: { app: "help-desk", appId: "app-1", version: 3, template: "reply", agentId: "agent-1", issueId: "issue-1", via: "app@help-desk@3" },
    }]);
    expect(t.issues.requestWakeup).toHaveBeenCalledWith("issue-1", C, { reason: "kyoube_app_task", actorUserId: "viewer" });
    expect(task).toEqual({
      id: "issue-1", template: "reply", rowId: "r1", status: "waiting", waitingReason: null,
      startedBy: { userId: "viewer" }, startedAt: new Date(t.clock.t).toISOString(), updatedAt: new Date(t.clock.t).toISOString(),
      result: null, url: "/HD/issues/HD-2",
    });
    expect(t.issues.get).not.toHaveBeenCalled();
    expect(t.store.setWaitingReason).not.toHaveBeenCalled();
  });

  it("the audit never carries row values or inputs", async () => {
    const t = setup();
    await t.service.start(ctx(), { rowId: "r1", inputs: { tone: SECRET_INPUT } });
    const json = JSON.stringify(t.audits);
    expect(json).not.toContain(SECRET_VALUE);
    expect(json).not.toContain(SECRET_INPUT);
    expect(json).not.toContain("Reply to");
  });

  it("starts a template without a table with no row", async () => {
    const t = setup();
    const task = await t.service.start(ctx({ template: NO_TABLE, templateKey: "hi" }), {});
    expect(task).toMatchObject({ template: "hi", rowId: null, status: "waiting" });
    expect(t.deps.readRow).not.toHaveBeenCalled();
    expect(t.store.insert.mock.calls[0]![0]).toMatchObject({ tableName: null, rowId: null });
    expect(t.audits[0]!.table).toBeNull();
  });

  it("Review Focus 3: a failed row write cancels the issue, rethrows the original error and never wakes", async () => {
    const original = new DataError("conflict", "already exists");
    const t = setup({ insertFails: original });
    const error = await t.service.start(ctx(), RAW).then(() => null, (e: unknown) => e);
    expect(error).toBe(original);
    expect(t.issues.update).toHaveBeenCalledWith("issue-1", { status: "cancelled" }, C, { actorUserId: "viewer" });
    expect(t.issuesById.get("issue-1")!.status).toBe("cancelled");
    expect(t.issues.requestWakeup).not.toHaveBeenCalled();
    expect(t.calls).toEqual(["create", "insert", "update"]);
  });

  it("Review Focus 3: a failed cancel is logged and the original error still wins", async () => {
    const original = new Error("constraint");
    const t = setup({ insertFails: original, updateFails: true });
    const error = await t.service.start(ctx(), RAW).then(() => null, (e: unknown) => e);
    expect(error).toBe(original);
    expect(t.issues.requestWakeup).not.toHaveBeenCalled();
    expect(t.logs).toHaveLength(1);
    expect(JSON.stringify(t.logs)).toContain("issue-1");
  });

  it("a soft-skipped wake-up leaves the task waiting with the scheduling reason", async () => {
    const t = setup({ wake: async () => ({ queued: false, runId: null }) });
    const task = await t.service.start(ctx(), RAW);
    expect(task).toMatchObject({ status: "waiting", waitingReason: "The agent will pick this up when the company's scheduling allows." });
    expect(t.store.setWaitingReason).toHaveBeenCalledWith("issue-1", "The agent will pick this up when the company's scheduling allows.");
  });

  it("a refused wake-up cancels the task as the viewer, closes it, audits the cancel and fails with a mapped reason", async () => {
    const cases: Array<[string, string]> = [
      ["Agent is not invokable in its current state", "The agent is paused or not available right now."],
      ["Budget hard stop reached for agent", "The agent is over its budget."],
      ["Issue has open blockers: secret-thing", "The agent couldn't be started right now."],
    ];
    for (const [message, reason] of cases) {
      const t = setup({ wake: async () => { throw new Error(message); } });
      const error = await expectCode(t.service.start(ctx(), RAW), "disabled", `${reason} The task was cancelled; try again later.`);
      expect(error.message).not.toContain(message);
      expect(t.calls).toEqual(["create", "insert", "wake", "update"]);
      expect(t.issues.update).toHaveBeenCalledWith("issue-1", { status: "cancelled" }, C, { actorUserId: "viewer" });
      expect(t.issuesById.get("issue-1")!.status).toBe("cancelled");
      expect(t.rows.get("issue-1")!.closed).toBe(true);
      expect(t.audits.map((a) => a.operation)).toEqual(["app_task_start", "app_task_cancel"]);
      expect(t.audits[1]).toMatchObject({ companyId: C, actor: VIEWER, table: "tickets" });
      expect(t.audits[1]!.details).toEqual({ app: "help-desk", appId: "app-1", version: 3, template: "reply", agentId: "agent-1", issueId: "issue-1", via: "app@help-desk@3", reason: "wake_refused" });
    }
  });

  it("a refused wake-up whose cancel fails is logged, left open and still fails the start", async () => {
    const t = setup({ wake: async () => { throw new Error("Agent is not invokable"); }, updateFails: true });
    await expectCode(t.service.start(ctx(), RAW), "disabled", "The agent is paused or not available right now. The task was cancelled; try again later.");
    expect(t.logs.map((l) => l.message)).toEqual(["app task issue not cancelled after its wake-up was refused"]);
    expect(t.rows.get("issue-1")!.closed).toBe(false);
    expect(t.audits.map((a) => a.operation)).toEqual(["app_task_start"]);
  });

  it("a failure to record the scheduling reason does not fail the start", async () => {
    const t = setup({ wake: async () => ({ queued: false, runId: null }), setWaitingFails: true });
    await expect(t.service.start(ctx(), RAW)).resolves.toMatchObject({ status: "waiting", waitingReason: "The agent will pick this up when the company's scheduling allows." });
  });
});

describe("waitingReasonFor", () => {
  it("maps known refusals and hides everything else", () => {
    expect(waitingReasonFor(new Error("Agent is not invokable in its current state"))).toBe("The agent is paused or not available right now.");
    expect(waitingReasonFor(new Error("over budget: monthly limit"))).toBe("The agent is over its budget.");
    expect(waitingReasonFor(new Error("Budget exceeded"))).toBe("The agent is over its budget.");
    expect(waitingReasonFor(new Error("Issue is not wakeable in status: backlog"))).toBe("The agent couldn't be started right now.");
    expect(waitingReasonFor("not a real error")).toBe("The agent couldn't be started right now.");
    expect(waitingReasonFor(null)).toBe("The agent couldn't be started right now.");
  });
});

describe("TaskService.get", () => {
  async function started(opts: Options = {}) {
    const t = setup(opts);
    const task = await t.service.start(ctx(), RAW);
    return { ...t, task };
  }

  it("Review Focus 5: another app, another company, or an unknown id is not_found without reading the issue", async () => {
    const t = await started();
    await expectCode(t.service.get(C, VIEWER, "app-2", t.task.id), "not_found", "no task from this app has that id");
    await expectCode(t.service.get(OTHER_C, VIEWER, APP.id, t.task.id), "not_found", "no task from this app has that id");
    await expectCode(t.service.get(C, VIEWER, APP.id, "issue-never-from-an-app"), "not_found", "no task from this app has that id");
    expect(t.issues.get).not.toHaveBeenCalled();
    expect(t.issues.listComments).not.toHaveBeenCalled();
  });

  it("an issue the core no longer returns is not_found", async () => {
    const t = await started();
    t.issuesById.delete(t.task.id);
    await expectCode(t.service.get(C, VIEWER, APP.id, t.task.id), "not_found");
  });

  it("maps the issue's status and reads updatedAt from it", async () => {
    const t = await started();
    const cases: Array<[string, string]> = [["backlog", "waiting"], ["todo", "waiting"], ["in_progress", "working"], ["in_review", "needs_review"], ["blocked", "blocked"], ["done", "done"], ["cancelled", "cancelled"]];
    for (const [core, mapped] of cases) {
      t.issuesById.get(t.task.id)!.status = core;
      t.issuesById.get(t.task.id)!.updatedAt = "2026-10-11T10:00:00.000Z";
      const task = await t.service.get(C, VIEWER, APP.id, t.task.id);
      expect(task.status).toBe(mapped);
      expect(task.updatedAt).toBe("2026-10-11T10:00:00.000Z");
      expect(task.url).toBe(t.task.url);
    }
  });

  it("result is the newest live comment by the assigned agent, only when done or needing review", async () => {
    const t = await started();
    t.comments.set(t.task.id, [
      { body: "from a user", authorType: "user", createdAt: "2026-10-11T10:05:00Z" },
      { body: "from another agent", authorType: "agent", authorAgentId: "agent-2", createdAt: "2026-10-11T10:04:00Z" },
      { body: "deleted reply", authorType: "agent", authorAgentId: "agent-1", createdAt: "2026-10-11T10:03:00Z", deletedAt: "2026-10-11T10:06:00Z" },
      { body: "older reply", authorType: "agent", authorAgentId: "agent-1", createdAt: "2026-10-11T10:01:00Z" },
      { body: "newest reply", authorType: "agent", authorAgentId: "agent-1", createdAt: "2026-10-11T10:02:00Z" },
      { body: "system note", authorType: "system", authorAgentId: "agent-1", createdAt: "2026-10-11T10:07:00Z" },
    ]);
    const issue = t.issuesById.get(t.task.id)!;
    issue.status = "in_progress";
    expect((await t.service.get(C, VIEWER, APP.id, t.task.id)).result).toBeNull();
    expect(t.issues.listComments).not.toHaveBeenCalled();
    issue.status = "blocked";
    expect((await t.service.get(C, VIEWER, APP.id, t.task.id)).result).toBeNull();
    issue.status = "in_review";
    expect((await t.service.get(C, VIEWER, APP.id, t.task.id)).result).toBe("newest reply");
    issue.status = "done";
    expect((await t.service.get(C, VIEWER, APP.id, t.task.id)).result).toBe("newest reply");
    expect(t.issues.listComments).toHaveBeenCalledWith(t.task.id, C);
    issue.status = "cancelled";
    expect((await t.service.get(C, VIEWER, APP.id, t.task.id)).result).toBeNull();
  });

  it("result is null without a reply and cut at 20,000 characters", async () => {
    const t = await started();
    t.issuesById.get(t.task.id)!.status = "done";
    expect((await t.service.get(C, VIEWER, APP.id, t.task.id)).result).toBeNull();
    t.comments.set(t.task.id, [{ body: "x".repeat(25_000), authorType: "agent", authorAgentId: "agent-1", createdAt: new Date() .toISOString() }]);
    const result = (await t.service.get(C, VIEWER, APP.id, t.task.id)).result!;
    expect(result).toHaveLength(20_001);
    expect(result.endsWith("…")).toBe(true);
  });

  it("marks done and cancelled tasks closed", async () => {
    const t = await started();
    t.issuesById.get(t.task.id)!.status = "in_progress";
    await t.service.get(C, VIEWER, APP.id, t.task.id);
    expect(t.store.markClosed).not.toHaveBeenCalled();
    t.issuesById.get(t.task.id)!.status = "done";
    await t.service.get(C, VIEWER, APP.id, t.task.id);
    expect(t.store.markClosed).toHaveBeenCalledWith(t.task.id);
  });

  it("shows the waiting reason only while waiting", async () => {
    const t = await started({ wake: async () => ({ queued: false, runId: null }) });
    expect((await t.service.get(C, VIEWER, APP.id, t.task.id)).waitingReason).toBe("The agent will pick this up when the company's scheduling allows.");
    t.issuesById.get(t.task.id)!.status = "in_progress";
    expect((await t.service.get(C, VIEWER, APP.id, t.task.id)).waitingReason).toBeNull();
  });

  it("never wakes the agent again: a waiting task is left to the core's scheduling", async () => {
    const t = await started({ wake: async () => ({ queued: false, runId: null }) });
    expect(t.issues.requestWakeup).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i++) {
      t.clock.t += 120_000;
      expect(await t.service.get(C, VIEWER, APP.id, t.task.id)).toMatchObject({ status: "waiting", waitingReason: "The agent will pick this up when the company's scheduling allows." });
    }
    expect(t.issues.requestWakeup).toHaveBeenCalledTimes(1);
  });
});

describe("TaskService.list", () => {
  it(`reads at most ${LIST_LIMIT} rows newest first, passes the filter and omits vanished issues`, async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) {
      await t.service.start(ctx(), RAW);
      t.clock.t += 1000;
    }
    t.issuesById.delete("issue-2");
    const tasks = await t.service.list(C, VIEWER, APP.id, { template: "reply", rowId: "r1" });
    expect(tasks.map((task) => task.id)).toEqual(["issue-3", "issue-1"]);
    expect(t.store.list).toHaveBeenCalledWith(C, APP.id, { template: "reply", rowId: "r1", limit: 50 });
    expect(await t.service.list(C, VIEWER, "app-2", {})).toEqual([]);
  });

  it("reads at most 10 issues at a time", async () => {
    const t = setup();
    for (let i = 0; i < 25; i++) {
      await t.service.start(ctx(), RAW);
      t.clock.t += 61_000;
    }
    let inFlight = 0;
    let most = 0;
    const realGet = t.issues.get.getMockImplementation()!;
    t.issues.get.mockImplementation(async (issueId: string, companyId: string) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight--;
      return realGet(issueId, companyId);
    });
    const tasks = await t.service.list(C, VIEWER, APP.id, {});
    expect(tasks).toHaveLength(25);
    expect(most).toBe(10);
  });
});

describe("TaskService.cancel", () => {
  const MEMBER: DataActor = { kind: "user", id: "member", runId: null };
  const ADMIN: DataActor = { kind: "user", id: "admin", runId: null };
  const OWNER: DataActor = { kind: "user", id: "owner", runId: null };
  const CANCEL_APP = { id: APP.id, slug: APP.slug, version: 4 };

  async function started() {
    const t = setup({ roles: { admin: "admin", owner: "Owner", member: "member" } });
    const task = await t.service.start(ctx(), RAW);
    t.audits.length = 0;
    return { ...t, task };
  }

  it("the starter can cancel; the issue is cancelled as them, audited and closed", async () => {
    const t = await started();
    const task = await t.service.cancel(C, VIEWER, CANCEL_APP, t.task.id);
    expect(t.issues.update).toHaveBeenCalledWith(t.task.id, { status: "cancelled" }, C, { actorUserId: "viewer" });
    expect(t.audits).toEqual([{
      companyId: C, actor: VIEWER, operation: "app_task_cancel", table: "tickets",
      details: { app: "help-desk", appId: "app-1", version: 4, template: "reply", agentId: "agent-1", issueId: t.task.id, via: "app@help-desk@4" },
    }]);
    expect(t.store.markClosed).toHaveBeenCalledWith(t.task.id);
    expect(task).toMatchObject({ id: t.task.id, status: "cancelled", result: null, waitingReason: null, runMayContinue: false });
    expect(t.deps.resolveUserRole).not.toHaveBeenCalled();
  });

  it("an owner or admin can cancel someone else's task (role read fresh)", async () => {
    for (const actor of [ADMIN, OWNER]) {
      const t = await started();
      await expect(t.service.cancel(C, actor, CANCEL_APP, t.task.id)).resolves.toMatchObject({ status: "cancelled" });
      expect(t.deps.resolveUserRole).toHaveBeenCalledWith(C, actor.id, true);
      expect(t.audits[0]!.actor).toEqual(actor);
    }
  });

  it("another member and any agent are forbidden", async () => {
    const t = await started();
    await expectCode(t.service.cancel(C, MEMBER, CANCEL_APP, t.task.id), "forbidden", "only the person who started this task or a company admin can cancel it");
    await expectCode(t.service.cancel(C, { kind: "agent", id: "agent-1", runId: "run" }, CANCEL_APP, t.task.id), "forbidden");
    expect(t.issues.update).not.toHaveBeenCalled();
    expect(t.audits).toHaveLength(0);
  });

  it("Review Focus 5: another app, another company or an unknown id is not_found", async () => {
    const t = await started();
    await expectCode(t.service.cancel(C, VIEWER, { ...CANCEL_APP, id: "app-2" }, t.task.id), "not_found");
    await expectCode(t.service.cancel(OTHER_C, VIEWER, CANCEL_APP, t.task.id), "not_found");
    await expectCode(t.service.cancel(C, VIEWER, CANCEL_APP, "issue-never-from-an-app"), "not_found");
    expect(t.issues.get).not.toHaveBeenCalled();
    expect(t.issues.update).not.toHaveBeenCalled();
  });

  it("a done or cancelled task is a conflict", async () => {
    for (const status of ["done", "cancelled"]) {
      const t = await started();
      t.issuesById.get(t.task.id)!.status = status;
      await expectCode(t.service.cancel(C, VIEWER, CANCEL_APP, t.task.id), "conflict");
      expect(t.issues.update).not.toHaveBeenCalled();
      expect(t.audits).toHaveLength(0);
    }
  });

  it("says a run may continue when the task was working", async () => {
    const t = await started();
    t.issuesById.get(t.task.id)!.status = "in_progress";
    await expect(t.service.cancel(C, VIEWER, CANCEL_APP, t.task.id)).resolves.toMatchObject({ status: "cancelled", runMayContinue: true });
  });
});

describe("TaskService under need-to-know (SECURITY.md, Visibility, an app's tasks)", () => {
  const LISTED = "33333333-3333-4333-8333-333333333333";
  const UNLISTED = "44444444-4444-4444-8444-444444444444";
  const NEED_TO_KNOW: PolicyState = {
    state: "need_to_know",
    policy: compileCompanyPolicy({
      companyId: C, mode: "need_to_know", writtenAt: "2026-11-25T00:00:00.000Z",
      groups: [{ seesAll: false, members: ["viewer"], projects: [LISTED] }, { seesAll: true, members: ["sees-all"], projects: [] }],
    })!,
  };
  const ROLES = { viewer: "member", other: "member", owner: "owner", admin: "Admin", "sees-all": "member" };
  const as = (id: string): DataActor => ({ kind: "user", id, runId: null });
  const RESTRICTED = as("viewer");
  const AGENT: DataActor = { kind: "agent", id: "agent-1", runId: "run-1" };

  interface Seed { id: string; slot: number; startedBy?: string; status?: string; template?: string; rowId?: string | null; facts?: Partial<FakeIssue>; reply?: string; gone?: boolean }

  /** One app task put straight into the fakes: its row and its issue, at a fixed time, inserted oldest first. */
  function seed(t: ReturnType<typeof setup>, s: Seed) {
    const startedBy = s.startedBy ?? "other";
    const at = new Date(Date.UTC(2026, 10, 1) + s.slot * 1000).toISOString();
    t.rows.set(s.id, { issueId: s.id, companyId: C, appId: APP.id, appSlug: APP.slug, appVersion: 3, template: s.template ?? "reply", agentId: "agent-1", tableName: "tickets", rowId: s.rowId === undefined ? "r1" : s.rowId, startedBy, startedAt: at, waitingReason: null, closed: false });
    if (!s.gone) {
      t.issuesById.set(s.id, {
        id: s.id, identifier: `HD-${s.id}`, companyId: C, status: s.status ?? "todo", assigneeAgentId: "agent-1", updatedAt: at,
        projectId: null, parentId: null, createdByUserId: startedBy, assigneeUserId: null, responsibleUserId: startedBy, conversationUserId: null, ...s.facts,
      });
    }
    if (s.reply !== undefined) t.comments.set(s.id, [{ body: s.reply, authorType: "agent", authorAgentId: "agent-1", createdAt: at }]);
  }

  /** What a caller can tell about a refusal: its class, code, message and every own property. */
  async function refusal(promise: Promise<unknown>) {
    const error = await promise.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(DataError);
    const e = error as DataError;
    return { ctor: e.constructor, name: e.name, code: e.code, message: e.message, own: Object.entries(e) };
  }

  /**
   * One company's app, seen by a restricted person. Both worlds hold the same 55 tasks that person
   * may read, at the same times, with the same issues and replies; `hidden` adds 70 others, between
   * and above them: done with a reply, under a hidden parent, in a project their groups don't list,
   * and one whose issue the core no longer returns.
   */
  function world(hidden: boolean) {
    const t = setup({ policy: NEED_TO_KNOW, roles: ROLES });
    t.issuesById.set("my-parent", { id: "my-parent", identifier: "HD-P1", companyId: C, status: "todo", assigneeAgentId: null, updatedAt: "2026-10-01T00:00:00.000Z", createdByUserId: "viewer" });
    if (hidden) t.issuesById.set("hidden-parent", { id: "hidden-parent", identifier: "HD-P2", companyId: C, status: "todo", assigneeAgentId: null, updatedAt: "2026-10-01T00:00:00.000Z", createdByUserId: "other" });
    const readable: string[] = [];
    const hiddenIds: string[] = [];
    for (let slot = 0; slot < 125; slot += 1) {
      if (slot % 2 === 0 && slot < 110) {
        const id = `mine-${slot}`;
        readable.push(id);
        const kind = slot % 8;
        if (kind === 2) seed(t, { id, slot, startedBy: "other", facts: { assigneeUserId: "viewer" } });
        else if (kind === 4) seed(t, { id, slot, startedBy: "other", facts: { projectId: LISTED } });
        else if (kind === 6) seed(t, { id, slot, startedBy: "other", facts: { parentId: "my-parent" } });
        else seed(t, { id, slot, startedBy: "viewer", status: "done", reply: `MINE-REPLY-${slot}` });
      } else if (hidden) {
        const id = `theirs-${slot}`;
        hiddenIds.push(id);
        const kind = slot % 5;
        if (kind === 1) seed(t, { id, slot, facts: { parentId: "hidden-parent" }, status: "in_review", reply: `HIDDEN-REPLY-${slot}` });
        else if (kind === 2) seed(t, { id, slot, facts: { projectId: UNLISTED } });
        else if (kind === 3 && slot === 113) seed(t, { id, slot, gone: true });
        else seed(t, { id, slot, status: "done", reply: `HIDDEN-REPLY-${slot}` });
      }
    }
    return { ...t, readable: readable.reverse(), hiddenIds };
  }

  it("a restricted person's list holds only the tasks they may read, and none of the others' content", async () => {
    const t = world(true);
    const tasks = await t.service.list(C, RESTRICTED, APP.id, {});
    expect(tasks.map((task) => task.id)).toEqual(t.readable.slice(0, LIST_LIMIT));
    expect(tasks.find((task) => task.id === "mine-104")).toMatchObject({ status: "done", result: "MINE-REPLY-104", startedBy: { userId: "viewer" } });
    // Each way of being in a task: given it, its project listed, under a parent they made.
    expect(tasks.find((task) => task.id === "mine-106")).toMatchObject({ startedBy: { userId: "other" } });
    expect(tasks.find((task) => task.id === "mine-108")).toMatchObject({ startedBy: { userId: "other" } });
    expect(tasks.find((task) => task.id === "mine-102")).toMatchObject({ startedBy: { userId: "other" } });
    const text = JSON.stringify(tasks);
    expect(text).not.toContain("theirs-");
    expect(text).not.toContain("HIDDEN-REPLY");
    expect(JSON.stringify(t.logs)).not.toContain("HIDDEN-REPLY");
  });

  it("two worlds with the same readable tasks and different hidden ones give deep-equal lists, with any filter", async () => {
    const a = world(false);
    const b = world(true);
    for (const filter of [{}, { template: "reply" }, { rowId: "r1" }, { template: "reply", rowId: "r1" }]) {
      const inA = await a.service.list(C, RESTRICTED, APP.id, filter);
      const inB = await b.service.list(C, RESTRICTED, APP.id, filter);
      expect(inA).toHaveLength(LIST_LIMIT);
      expect(inB).toEqual(inA);
    }
    // Fewer readable tasks than a page: still the same, and every one of them.
    const few = (hidden: boolean) => {
      const t = setup({ policy: NEED_TO_KNOW, roles: ROLES });
      for (let slot = 0; slot < 80; slot += 1) {
        if (slot % 20 === 0) seed(t, { id: `mine-${slot}`, slot, startedBy: "viewer" });
        else if (hidden) seed(t, { id: `theirs-${slot}`, slot, status: "done", reply: "HIDDEN" });
      }
      return t;
    };
    const fewA = await few(false).service.list(C, RESTRICTED, APP.id, {});
    expect(fewA.map((task) => task.id)).toEqual(["mine-60", "mine-40", "mine-20", "mine-0"]);
    expect(await few(true).service.list(C, RESTRICTED, APP.id, {})).toEqual(fewA);
  });

  it("hidden tasks older than every readable one change nothing, whether the readable ones fill a page or not, and are not read once a page is full", async () => {
    const build = (readableCount: number, hiddenOlder: number) => {
      const t = setup({ policy: NEED_TO_KNOW, roles: ROLES });
      // The readable tasks at the same times in both worlds; the hidden ones before all of them.
      for (let i = 0; i < hiddenOlder; i += 1) seed(t, { id: `theirs-old-${i}`, slot: i, status: "done", reply: "HIDDEN-OLD" });
      for (let i = 0; i < readableCount; i += 1) seed(t, { id: `mine-${i}`, slot: 100 + i, startedBy: "viewer" });
      return t;
    };
    for (const count of [1, 3, 49, LIST_LIMIT, LIST_LIMIT + 1, 55, 60]) {
      const a = build(count, 0);
      const b = build(count, 30);
      const inA = await a.service.list(C, RESTRICTED, APP.id, {});
      const inB = await b.service.list(C, RESTRICTED, APP.id, {});
      expect(inA, `${count}`).toHaveLength(Math.min(count, LIST_LIMIT));
      expect(inA[0]!.id, `${count}`).toBe(`mine-${count - 1}`);
      expect(inB, `${count}`).toEqual(inA);
      expect(JSON.stringify(inB)).not.toContain("HIDDEN-OLD");
      const oldReads = b.issues.get.mock.calls.map(([id]) => id).filter((id) => id.startsWith("theirs-old-"));
      expect(oldReads, `${count}`).toHaveLength(count >= LIST_LIMIT ? 0 : 30);
    }
  });

  it("get of a task they may not read is the same not_found as an id no task has, without reading its reply", async () => {
    const a = world(false);
    const b = world(true);
    const missing = await refusal(b.service.get(C, RESTRICTED, APP.id, "issue-never-from-an-app"));
    expect(missing).toMatchObject({ code: "not_found", message: "not_found: no task from this app has that id" });
    for (const id of b.hiddenIds) {
      expect(await refusal(b.service.get(C, RESTRICTED, APP.id, id))).toEqual(missing);
      expect(await refusal(a.service.get(C, RESTRICTED, APP.id, id))).toEqual(missing);
    }
    expect(b.issues.listComments).not.toHaveBeenCalled();
  });

  it("cancel of a task they may not read is the same not_found as an id no task has, and touches nothing", async () => {
    const CANCEL = { id: APP.id, slug: APP.slug, version: 3 };
    const b = world(true);
    const missing = await refusal(b.service.cancel(C, RESTRICTED, CANCEL, "issue-never-from-an-app"));
    expect(missing).toMatchObject({ code: "not_found", message: "not_found: no task from this app has that id" });
    // Done, in review under a hidden parent, in an unlisted project, and one the core no longer returns.
    expect(b.hiddenIds).toContain("theirs-113");
    for (const id of b.hiddenIds) expect(await refusal(b.service.cancel(C, RESTRICTED, CANCEL, id)), id).toEqual(missing);
    // A host that fails while deciding one task answers the same.
    const realGet = b.issues.get.getMockImplementation()!;
    b.issues.get.mockImplementation(async (issueId: string, companyId: string) => {
      if (issueId === "theirs-1") throw new Error("host down");
      return realGet(issueId, companyId);
    });
    expect(await refusal(b.service.cancel(C, RESTRICTED, CANCEL, "theirs-1"))).toEqual(missing);
    expect(b.issues.update).not.toHaveBeenCalled();
    expect(b.audits).toEqual([]);
    expect(b.issues.listComments).not.toHaveBeenCalled();
  });

  it("cancel of a task they may read but did not start stays forbidden; the starter and a manager still cancel", async () => {
    const CANCEL = { id: APP.id, slug: APP.slug, version: 3 };
    const t = world(true);
    // Given to them, in a listed project, under a parent they made: readable, not theirs to cancel.
    for (const id of ["mine-106", "mine-108", "mine-102"]) {
      expect(await refusal(t.service.cancel(C, RESTRICTED, CANCEL, id)), id).toMatchObject({ code: "forbidden", message: "forbidden: only the person who started this task or a company admin can cancel it" });
    }
    seed(t, { id: "mine-open", slot: 200, startedBy: "viewer" });
    await expect(t.service.cancel(C, RESTRICTED, CANCEL, "mine-open")).resolves.toMatchObject({ id: "mine-open", status: "cancelled" });
    await expect(t.service.cancel(C, as("admin"), CANCEL, "theirs-1")).resolves.toMatchObject({ id: "theirs-1", status: "cancelled" });
    expect(t.issues.update.mock.calls.map(([id]) => id)).toEqual(["mine-open", "theirs-1"]);
  });

  it("cancel answers as before where need-to-know holds nobody back, and a failed role lookup does not tell a hidden id from an unknown one", async () => {
    const CANCEL = { id: APP.id, slug: APP.slug, version: 3 };
    for (const policy of [undefined, OPEN]) {
      const t = setup({ policy, roles: ROLES });
      seed(t, { id: "theirs", slot: 1 });
      seed(t, { id: "gone", slot: 2, gone: true });
      for (const id of ["theirs", "gone"]) expect((await refusal(t.service.cancel(C, RESTRICTED, CANCEL, id))).code).toBe("forbidden");
      // A role lookup that fails is the lookup's own error, as it was.
      t.deps.resolveUserRole.mockRejectedValue(new Error("members api down"));
      await expect(t.service.cancel(C, RESTRICTED, CANCEL, "theirs")).rejects.toThrow("members api down");
    }
    const t = setup({ policy: NEED_TO_KNOW, roles: ROLES });
    seed(t, { id: "theirs", slot: 1 });
    seed(t, { id: "given", slot: 2, facts: { assigneeUserId: "viewer" } });
    // Only the fresh lookup cancel makes fails; the cached one need-to-know reads still answers.
    t.deps.resolveUserRole.mockImplementation(async (_companyId: string, userId: string, ...rest: unknown[]) => {
      if (rest[0] === true) throw new Error("members api down");
      return (ROLES as Record<string, string>)[userId] ?? "member";
    });
    expect(await refusal(t.service.cancel(C, RESTRICTED, CANCEL, "theirs"))).toEqual(await refusal(t.service.cancel(C, RESTRICTED, CANCEL, "never")));
    await expect(t.service.cancel(C, RESTRICTED, CANCEL, "given")).rejects.toThrow("members api down");
  });

  it("get of a task they may read answers exactly what anyone who sees everything gets", async () => {
    const t = world(true);
    for (const id of ["mine-108", "mine-106", "mine-104", "mine-102"]) {
      const theirs = await t.service.get(C, RESTRICTED, APP.id, id);
      expect(theirs.id).toBe(id);
      expect(await t.service.get(C, as("owner"), APP.id, id)).toEqual(theirs);
    }
  });

  it("everyone need-to-know does not hold back reads the store and the issues exactly as before and gets every task", async () => {
    const build = (policy: PolicyState | undefined) => {
      const t = setup({ policy, roles: ROLES });
      for (let slot = 0; slot < 60; slot += 1) seed(t, { id: `task-${slot}`, slot, startedBy: slot % 3 === 0 ? "viewer" : "other", status: slot % 2 ? "done" : "todo", reply: `REPLY-${slot}` });
      return t;
    };
    const baseline = build(undefined);
    const expectedList = await baseline.service.list(C, RESTRICTED, APP.id, { template: "reply" });
    const expectedGet = await baseline.service.get(C, RESTRICTED, APP.id, "task-58");
    expect(expectedList).toHaveLength(LIST_LIMIT);
    const cases: Array<{ name: string; policy: PolicyState | undefined; actor: DataActor; asksRole: boolean }> = [
      { name: "need-to-know never turned on (as on an unlicensed instance)", policy: undefined, actor: RESTRICTED, asksRole: false },
      { name: "an open company", policy: OPEN, actor: RESTRICTED, asksRole: false },
      { name: "an owner", policy: NEED_TO_KNOW, actor: as("owner"), asksRole: true },
      { name: "an admin", policy: NEED_TO_KNOW, actor: as("admin"), asksRole: true },
      { name: "a sees-all group", policy: NEED_TO_KNOW, actor: as("sees-all"), asksRole: true },
      { name: "an agent", policy: NEED_TO_KNOW, actor: AGENT, asksRole: false },
    ];
    for (const { name, policy, actor, asksRole } of cases) {
      const t = build(policy);
      expect(await t.service.list(C, actor, APP.id, { template: "reply" }), name).toEqual(expectedList);
      expect(t.store.list.mock.calls, name).toEqual([[C, APP.id, { template: "reply", rowId: undefined, limit: LIST_LIMIT }]]);
      expect(t.issues.get.mock.calls.map(([id]) => id).sort(), name).toEqual(expectedList.map((task) => task.id).sort());
      expect(await t.service.get(C, actor, APP.id, "task-58"), name).toEqual(expectedGet);
      expect(t.store.get.mock.calls, name).toEqual([[C, APP.id, "task-58"]]);
      expect(t.deps.resolveUserRole.mock.calls.length > 0, name).toBe(asksRole);
    }
  });

  /**
   * A policy or role that cannot be read: one retryable refusal (a watch waits it out), decided
   * before any task is read, so it is the same for their own task, a hidden one and an unknown id.
   */
  async function expectUndecided(t: ReturnType<typeof setup>, actor: DataActor) {
    t.store.list.mockClear();
    t.store.get.mockClear();
    t.issues.get.mockClear();
    const undecided = await refusal(t.service.list(C, actor, APP.id, {}));
    expect(undecided).toMatchObject({ code: "provider_unavailable", message: visibilityUndecided().message });
    for (const id of ["never", "mine", "theirs"]) expect(await refusal(t.service.get(C, actor, APP.id, id)), id).toEqual(undecided);
    expect(t.store.list).not.toHaveBeenCalled();
    expect(t.store.get).not.toHaveBeenCalled();
    expect(t.issues.get).not.toHaveBeenCalled();
    expect(t.issues.listComments).not.toHaveBeenCalled();
    // A cancel reads the row first, so for a task they did not start it stays an unknown id's not_found.
    expect(await refusal(t.service.cancel(C, actor, { id: APP.id, slug: APP.slug, version: 3 }, "theirs"))).toEqual(await refusal(t.service.cancel(C, actor, { id: APP.id, slug: APP.slug, version: 3 }, "never")));
    expect(t.issues.update).not.toHaveBeenCalled();
  }

  it("a policy that cannot be read: a restricted person is told to try again, even for their own task; an admin still gets everything", async () => {
    const t = setup({ policy: new Error("EIO"), roles: ROLES });
    seed(t, { id: "mine", slot: 1, startedBy: "viewer" });
    seed(t, { id: "theirs", slot: 2, status: "done", reply: "HIDDEN" });
    await expectUndecided(t, RESTRICTED);
    expect(visibilityUndecided().message).not.toContain("HIDDEN");
    expect((await t.service.list(C, as("admin"), APP.id, {})).map((task) => task.id)).toEqual(["theirs", "mine"]);
    // A policy the core reads as closed (its file is unreadable) answers the same.
    const closed = setup({ policy: { state: "closed", reason: "company policy unreadable" }, roles: ROLES });
    seed(closed, { id: "mine", slot: 1, startedBy: "viewer" });
    seed(closed, { id: "theirs", slot: 2, status: "done", reply: "HIDDEN" });
    await expectUndecided(closed, RESTRICTED);
    expect((await closed.service.list(C, as("owner"), APP.id, {})).map((task) => task.id)).toEqual(["theirs", "mine"]);
  });

  it("a role that cannot be read in a need-to-know company: everyone, owners too, is told to try again, and no crash", async () => {
    const t = setup({ policy: NEED_TO_KNOW, roles: ROLES });
    seed(t, { id: "mine", slot: 1, startedBy: "viewer" });
    seed(t, { id: "theirs", slot: 2, status: "done", reply: "HIDDEN" });
    t.deps.resolveUserRole.mockRejectedValue(new Error("members api down"));
    await expectUndecided(t, RESTRICTED);
    t.store.list.mockClear();
    expect((await refusal(t.service.list(C, as("owner"), APP.id, {}))).code).toBe("provider_unavailable");
    expect(t.store.list).not.toHaveBeenCalled();
    // Once the role reads again, the same person's answers are back.
    t.deps.resolveUserRole.mockImplementation(async (_companyId: string, userId: string) => (ROLES as Record<string, string>)[userId] ?? "member");
    expect((await t.service.list(C, RESTRICTED, APP.id, {})).map((task) => task.id)).toEqual(["mine"]);
  });

  it("a task or parent the host fails to read while deciding: the list answers nothing and get answers as for a missing id, logged with ids only", async () => {
    for (const failing of ["theirs-3", "hidden-parent"]) {
      const t = setup({ policy: NEED_TO_KNOW, roles: ROLES });
      t.issuesById.set("hidden-parent", { id: "hidden-parent", identifier: "HD-P", companyId: C, status: "todo", assigneeAgentId: null, updatedAt: "2026-10-01T00:00:00.000Z", createdByUserId: "other" });
      seed(t, { id: "mine-1", slot: 1, startedBy: "viewer" });
      seed(t, { id: "theirs-2", slot: 2, facts: { parentId: "hidden-parent" }, status: "done", reply: "HIDDEN" });
      seed(t, { id: "theirs-3", slot: 3, status: "done", reply: "HIDDEN" });
      seed(t, { id: "mine-4", slot: 4, startedBy: "viewer" });
      const realGet = t.issues.get.getMockImplementation()!;
      t.issues.get.mockImplementation(async (issueId: string, companyId: string) => {
        if (issueId === failing) throw new Error("host down");
        return realGet(issueId, companyId);
      });
      expect(await t.service.list(C, RESTRICTED, APP.id, {}), failing).toEqual([]);
      const target = failing === "hidden-parent" ? "theirs-2" : failing;
      expect(await refusal(t.service.get(C, RESTRICTED, APP.id, target))).toEqual(await refusal(t.service.get(C, RESTRICTED, APP.id, "never")));
      expect(t.logs.length, failing).toBeGreaterThan(0);
      expect(JSON.stringify(t.logs)).not.toContain("HIDDEN");
    }
  });

  it("a failure among tasks after the first 50 readable ones does not change the answer", async () => {
    const t = setup({ policy: NEED_TO_KNOW, roles: ROLES });
    // Newest first: 9 readable, 9 hidden, 41 readable, then the one that fails — 60 tasks, so the
    // 50th readable one (the 59th task) is decided in the same batch of ten as the failing 60th.
    let slot = 0;
    seed(t, { id: "fails", slot: slot++ });
    for (let i = 0; i < 41; i += 1) seed(t, { id: `mine-old-${i}`, slot: slot++, startedBy: "viewer" });
    for (let i = 0; i < 9; i += 1) seed(t, { id: `theirs-${i}`, slot: slot++ });
    for (let i = 0; i < 9; i += 1) seed(t, { id: `mine-new-${i}`, slot: slot++, startedBy: "viewer" });
    const realGet = t.issues.get.getMockImplementation()!;
    t.issues.get.mockImplementation(async (issueId: string, companyId: string) => {
      if (issueId === "fails") throw new Error("host down");
      return realGet(issueId, companyId);
    });
    const tasks = await t.service.list(C, RESTRICTED, APP.id, {});
    expect(tasks).toHaveLength(LIST_LIMIT);
    expect(tasks.every((task) => task.id.startsWith("mine-"))).toBe(true);
    // The failing task was read, and failed, in that batch; only the tasks before the 50th readable one count.
    expect(t.issues.get.mock.calls.map(([id]) => id)).toContain("fails");
  });

  it("a list of 500 app tasks reads the store once and each task's issue once, at most 10 at a time, and stops at 50 readable", async () => {
    const t = setup({ policy: NEED_TO_KNOW, roles: ROLES });
    for (let slot = 0; slot < 500; slot += 1) seed(t, { id: `task-${slot}`, slot, startedBy: slot % 200 === 0 ? "viewer" : "other", status: "done", reply: `REPLY-${slot}` });
    let inFlight = 0;
    let most = 0;
    const realGet = t.issues.get.getMockImplementation()!;
    t.issues.get.mockImplementation(async (issueId: string, companyId: string) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return realGet(issueId, companyId);
    });
    const tasks = await t.service.list(C, RESTRICTED, APP.id, {});
    expect(tasks.map((task) => task.id)).toEqual(["task-400", "task-200", "task-0"]);
    expect(t.store.list.mock.calls).toEqual([[C, APP.id, { template: undefined, rowId: undefined, limit: null }]]);
    expect(t.issues.get).toHaveBeenCalledTimes(500);
    expect(new Set(t.issues.get.mock.calls.map(([id]) => id)).size).toBe(500);
    expect(most).toBe(10);
    expect(t.issues.listComments).toHaveBeenCalledTimes(3);
    expect(t.policy.read).toHaveBeenCalledTimes(1);
    expect(t.deps.resolveUserRole).toHaveBeenCalledTimes(1);

    const all = setup({ policy: NEED_TO_KNOW, roles: ROLES });
    for (let slot = 0; slot < 500; slot += 1) seed(all, { id: `task-${slot}`, slot, startedBy: "viewer" });
    expect(await all.service.list(C, RESTRICTED, APP.id, {})).toHaveLength(LIST_LIMIT);
    expect(all.issues.get).toHaveBeenCalledTimes(LIST_LIMIT);
  });

  describe("a done task's result text, kept between reads", () => {
    const later = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

    it("is read from the comments once while the issue is unchanged, and again once the issue changes", async () => {
      const t = setup();
      seed(t, { id: "done-1", slot: 1, status: "done", reply: "FIRST" });
      for (let i = 0; i < 3; i += 1) expect((await t.service.get(C, VIEWER, APP.id, "done-1")).result).toBe("FIRST");
      expect(t.issues.listComments).toHaveBeenCalledTimes(1);
      // A new reply, as the core records one: the comment, and the issue's updatedAt moved.
      const issue = t.issuesById.get("done-1")!;
      t.comments.get("done-1")!.push({ body: "SECOND", authorType: "agent", authorAgentId: "agent-1", createdAt: later(issue.updatedAt, 1000) });
      issue.updatedAt = later(issue.updatedAt, 1000);
      expect((await t.service.get(C, VIEWER, APP.id, "done-1")).result).toBe("SECOND");
      expect(t.issues.listComments).toHaveBeenCalledTimes(2);
    });

    it("a done task reopened and done again with a new reply shows the new reply", async () => {
      const t = setup();
      seed(t, { id: "done-1", slot: 1, status: "done", reply: "FIRST" });
      expect((await t.service.get(C, VIEWER, APP.id, "done-1")).result).toBe("FIRST");
      // Each change of status moves the issue's updatedAt, as the core's issue update does.
      const issue = t.issuesById.get("done-1")!;
      issue.status = "in_progress";
      issue.updatedAt = later(issue.updatedAt, 1000);
      expect(await t.service.get(C, VIEWER, APP.id, "done-1")).toMatchObject({ status: "working", result: null });
      t.comments.get("done-1")!.push({ body: "SECOND", authorType: "agent", authorAgentId: "agent-1", createdAt: later(issue.updatedAt, 1000) });
      issue.status = "done";
      issue.updatedAt = later(issue.updatedAt, 2000);
      expect(await t.service.get(C, VIEWER, APP.id, "done-1")).toMatchObject({ status: "done", result: "SECOND" });
      expect(await t.service.get(C, VIEWER, APP.id, "done-1")).toMatchObject({ status: "done", result: "SECOND" });
      expect(t.issues.listComments).toHaveBeenCalledTimes(2);
    });

    it(`is read again ${RESULT_MEMO_MS / 60_000} minutes after it was read, whatever the issue says`, async () => {
      const t = setup();
      seed(t, { id: "done-1", slot: 1, status: "done", reply: "FIRST" });
      expect((await t.service.get(C, VIEWER, APP.id, "done-1")).result).toBe("FIRST");
      // A reply gone without the issue moving (the core's permanent deletion of an agent does this).
      t.comments.set("done-1", []);
      t.clock.t += RESULT_MEMO_MS - 1;
      expect((await t.service.get(C, VIEWER, APP.id, "done-1")).result).toBe("FIRST");
      t.clock.t += 1;
      expect((await t.service.get(C, VIEWER, APP.id, "done-1")).result).toBeNull();
      expect(t.issues.listComments).toHaveBeenCalledTimes(2);
    });

    it(`keeps the ${RESULT_MEMO_SIZE} read most recently`, async () => {
      const t = setup();
      for (let slot = 0; slot <= RESULT_MEMO_SIZE; slot += 1) seed(t, { id: `done-${slot}`, slot, status: "done", reply: `REPLY-${slot}` });
      for (let slot = 0; slot <= RESULT_MEMO_SIZE; slot += 1) await t.service.get(C, VIEWER, APP.id, `done-${slot}`);
      expect(t.issues.listComments).toHaveBeenCalledTimes(RESULT_MEMO_SIZE + 1);
      // The first was dropped to make room for the last; reading it again drops the second.
      expect((await t.service.get(C, VIEWER, APP.id, "done-0")).result).toBe("REPLY-0");
      expect(t.issues.listComments).toHaveBeenCalledTimes(RESULT_MEMO_SIZE + 2);
      expect((await t.service.get(C, VIEWER, APP.id, `done-${RESULT_MEMO_SIZE}`)).result).toBe(`REPLY-${RESULT_MEMO_SIZE}`);
      expect(t.issues.listComments).toHaveBeenCalledTimes(RESULT_MEMO_SIZE + 2);
      expect((await t.service.get(C, VIEWER, APP.id, "done-1")).result).toBe("REPLY-1");
      expect(t.issues.listComments).toHaveBeenCalledTimes(RESULT_MEMO_SIZE + 3);
    });

    it("is never kept for a task in review, nor for a done task with no reply yet", async () => {
      const t = setup();
      seed(t, { id: "review-1", slot: 1, status: "in_review", reply: "DRAFT" });
      seed(t, { id: "done-2", slot: 2, status: "done" });
      for (let i = 0; i < 2; i += 1) {
        expect((await t.service.get(C, VIEWER, APP.id, "review-1")).result).toBe("DRAFT");
        expect((await t.service.get(C, VIEWER, APP.id, "done-2")).result).toBeNull();
      }
      expect(t.issues.listComments).toHaveBeenCalledTimes(4);
    });

    it("a list reads each done task's comments once over repeated lists", async () => {
      const t = setup();
      for (let slot = 0; slot < 5; slot += 1) seed(t, { id: `done-${slot}`, slot, status: "done", reply: `REPLY-${slot}` });
      const first = await t.service.list(C, VIEWER, APP.id, {});
      expect(await t.service.list(C, VIEWER, APP.id, {})).toEqual(first);
      expect(first.map((task) => task.result)).toEqual(["REPLY-4", "REPLY-3", "REPLY-2", "REPLY-1", "REPLY-0"]);
      expect(t.issues.listComments).toHaveBeenCalledTimes(5);
    });

    it("is consulted only after the reader may read the task: a text kept for an owner reaches no restricted person", async () => {
      const t = setup({ policy: NEED_TO_KNOW, roles: ROLES });
      seed(t, { id: "theirs-1", slot: 1, status: "done", reply: "HIDDEN-REPLY" });
      seed(t, { id: "mine-2", slot: 2, startedBy: "viewer", status: "done", reply: "MINE-REPLY" });
      expect((await t.service.get(C, as("owner"), APP.id, "theirs-1")).result).toBe("HIDDEN-REPLY");
      expect(await refusal(t.service.get(C, RESTRICTED, APP.id, "theirs-1"))).toEqual(await refusal(t.service.get(C, RESTRICTED, APP.id, "no-such-task")));
      const listed = await t.service.list(C, RESTRICTED, APP.id, {});
      expect(listed.map((task) => task.id)).toEqual(["mine-2"]);
      expect(JSON.stringify(listed)).not.toContain("HIDDEN-REPLY");
    });
  });
});
