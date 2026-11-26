import type { IssueLike } from "../src/model.js";

/** A task as the fake core keeps it: what the model reads, plus the fields its list filters on. */
export type CoreIssue = IssueLike & { priority?: string; originKind?: string };

const PRIORITY: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const ms = (value: Date | string | null | undefined) => (value == null ? 0 : value instanceof Date ? value.getTime() : Date.parse(value));

/**
 * GET /api/companies/:companyId/issues as core 2026.1117.0 answers it (routes/issues.js and
 * services/issues.js `list`), for the filters Studio sends: `status` (a comma list), `assigneeAgentId`,
 * `participantAgentId` (assigned to or created by the agent; the core also counts its comments and
 * activity), `updatedSince`, `includeAgentCreatedTasks=false`, `sortField=updated` with `sortDir`
 * (else priority first, then the latest change), `limit` (500 by default, at most 1000) and `offset`,
 * with the X-Paperclip-Has-More header, and `view=index` (the same rows and `lastActivityAt`, without
 * `description`). Every row carries `lastActivityAt`, here its `updatedAt` (the fake keeps no comments).
 * Hidden tasks are never listed. Returns null for another path.
 *
 * With `visible`, it answers a person the core filters row by row (one without company scope, as
 * KyoubeAI's need-to-know makes a restricted person): the page is cut from the whole company's list,
 * then only the rows `visible` passes are kept, and no pagination header is sent
 * (`prepareIssueListForActor`, routes/issues.js:5907-5934 in 2026.1117.0).
 */
export function answerIssueList(url: string, issues: readonly CoreIssue[], visible?: (issue: CoreIssue) => boolean): Response | null {
  const parsed = new URL(url, "http://core.test");
  if (!/^\/api\/companies\/[^/]+\/issues$/.test(parsed.pathname)) return null;
  const q = parsed.searchParams;
  const statuses = q.get("status")?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  const assignee = q.get("assigneeAgentId");
  const participant = q.get("participantAgentId");
  const since = q.get("updatedSince");
  const humanOnly = q.get("includeAgentCreatedTasks") === "false";
  const limit = Math.min(1000, Math.max(1, Number(q.get("limit") ?? 500)));
  const offset = Number(q.get("offset") ?? 0);
  const rows = issues
    .filter((issue) => issue.hiddenAt == null)
    .filter((issue) => statuses.length === 0 || statuses.includes(issue.status))
    .filter((issue) => !assignee || issue.assigneeAgentId === assignee)
    .filter((issue) => !participant || issue.assigneeAgentId === participant || issue.createdByAgentId === participant)
    .filter((issue) => !since || ms(issue.updatedAt) > Date.parse(since))
    .filter((issue) => !humanOnly || (issue.createdByAgentId == null && issue.createdByUserId != null && ["manual", "onboarding_first_task"].includes(issue.originKind ?? "manual")))
    .sort((a, b) => {
      const byUpdated = ms(b.updatedAt) - ms(a.updatedAt) || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0);
      if (q.get("sortField") === "updated") return q.get("sortDir") === "asc" ? -byUpdated : byUpdated;
      return (PRIORITY[a.priority ?? "medium"] ?? 4) - (PRIORITY[b.priority ?? "medium"] ?? 4) || byUpdated;
    });
  const index = q.get("view") === "index";
  const page = rows.slice(offset, offset + limit).filter((issue) => !visible || visible(issue)).map((issue) => {
    const row = { ...issue, lastActivityAt: issue.updatedAt ?? null };
    if (!index) return row;
    const { description: _description, ...compact } = row as typeof row & { description?: string };
    return compact;
  });
  const pagination: Record<string, string> = visible ? {} : { "X-Paperclip-Has-More": String(rows.length > offset + limit), "X-Paperclip-Limit": String(limit) };
  return new Response(JSON.stringify(page), { status: 200, headers: { "Content-Type": "application/json", ...pagination } });
}

/** `count` tasks touched in the last few hours, newest first, assigned in turn to `agentIds`: mostly done, some open, none waiting on a person. */
export function busyCompany(count: number, agentIds: readonly string[], now = Date.now()): CoreIssue[] {
  return Array.from({ length: count }, (_, i) => {
    const at = new Date(now - (i + 1) * 60_000).toISOString();
    const status = i % 10 < 8 ? "done" : i % 10 === 8 ? "todo" : "in_progress";
    return {
      id: `busy-${i}`,
      identifier: `BAP-${1000 + i}`,
      title: `Busy task ${i}`,
      status,
      assigneeAgentId: agentIds[i % agentIds.length]!,
      createdByAgentId: agentIds[0]!,
      hiddenAt: null,
      createdAt: at,
      updatedAt: at,
      completedAt: status === "done" ? at : null,
    };
  });
}
