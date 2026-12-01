// The prompt a run sends agy: the core's wake context, the task's markdown and the agent's prompt
// template, rendered with the run's variables.
import type { AdapterExecutionContext } from "./types.js";
import { asNonEmptyString, asObject } from "./values.js";

const ANTIGRAVITY_DEFAULT_PROMPT_TEMPLATE = [
  "You are agent {{agent.id}} ({{agent.name}}).",
  "",
  "KyoubeAI runtime identity:",
  "- Agent ID: {{agent.id}}",
  "- Company ID: {{agent.companyId}}",
  "- Run ID: {{run.id}}",
  "- API base: {{paperclipApiUrl}}",
  "",
  "KyoubeAI API guidance:",
  "- Use `run_command` with `curl` for KyoubeAI API calls; rely on `$PAPERCLIP_API_URL`, `$PAPERCLIP_API_KEY`, and `$PAPERCLIP_RUN_ID` in the shell environment.",
  "- Include `-H \"Authorization: Bearer $PAPERCLIP_API_KEY\"` on API requests.",
  "- Include `-H \"X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID\"` on mutating issue requests.",
].join("\n");

function resolvePathValue(obj: Record<string, unknown>, dottedPath: string): string {
  const parts = dottedPath.split(".");
  let cursor: unknown = obj;
  for (const part of parts) {
    if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) {
      return "";
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }
  if (cursor === null || cursor === undefined) return "";
  if (typeof cursor === "string") return cursor;
  if (typeof cursor === "number" || typeof cursor === "boolean") return String(cursor);
  try {
    return JSON.stringify(cursor);
  } catch {
    return "";
  }
}

export function renderTemplate(template: string, data: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, p: string) =>
    resolvePathValue(data, p),
  );
}

function renderConditionalSections(template: string, vars: Record<string, unknown>): string {
  const isTruthy = (key: string) => {
    if (key === "noTask") return !vars.taskId;
    const value = vars[key];
    if (Array.isArray(value)) return value.length > 0;
    return Boolean(value);
  };
  return template.replace(
    /\{\{#([a-zA-Z0-9_.-]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g,
    (_match, key: string, body: string) => (isTruthy(key) ? body : ""),
  );
}

function joinPromptSections(sections: Array<string | null | undefined>): string {
  return sections
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean)
    .join("\n\n");
}

function renderWakePayloadSection(
  rawWake: unknown,
  options: { suppressIssueDescription?: boolean } = {},
): string {
  const wake = asObject(rawWake);
  if (Object.keys(wake).length === 0) return "";
  const lines: string[] = ["## KyoubeAI Wake Context"];

  const reason = asNonEmptyString(wake.reason);
  if (reason) lines.push(`- Wake reason: ${reason}`);

  const issue = asObject(wake.issue);
  const issueId = asNonEmptyString(issue.id);
  const identifier = asNonEmptyString(issue.identifier);
  const title = asNonEmptyString(issue.title);
  const status = asNonEmptyString(issue.status);
  const priority = asNonEmptyString(issue.priority);
  if (issueId || identifier || title) {
    lines.push(
      `- Issue: ${[identifier, title].filter(Boolean).join(" — ") || issueId}${issueId ? ` (id: ${issueId})` : ""}`,
    );
  }
  if (status) lines.push(`- Status: ${status}`);
  if (priority) lines.push(`- Priority: ${priority}`);

  if (!options.suppressIssueDescription) {
    const description = asNonEmptyString(issue.description);
    if (description) {
      lines.push("", "### Issue Description", description);
    }
  }

  const executionStage = asObject(wake.executionStage);
  const wakeRole = asNonEmptyString(executionStage.wakeRole);
  if (wakeRole) {
    lines.push(`- Execution stage role: ${wakeRole}`);
    const reviewReq = asObject(executionStage.reviewRequest);
    const reviewInstructions = asNonEmptyString(reviewReq.instructions);
    if (reviewInstructions) {
      lines.push(`- Review instructions: ${reviewInstructions}`);
    }
  }

  const questionResponse = asObject(wake.questionResponse);
  const questionSummary = asNonEmptyString(questionResponse.summaryMarkdown);
  if (questionSummary) {
    lines.push("", "### Answered Question Response", questionSummary);
  }

  const comments = Array.isArray(wake.comments) ? wake.comments : [];
  if (comments.length > 0) {
    lines.push("", "### Recent Comments");
    comments.forEach((rawComment, idx) => {
      const c = asObject(rawComment);
      const author = [asNonEmptyString(c.authorType), asNonEmptyString(c.authorId)].filter(Boolean).join(" ") || "unknown";
      const createdAt = asNonEmptyString(c.createdAt) || "unknown";
      const body = asNonEmptyString(c.body) || "";
      lines.push(`${idx + 1}. comment ${asNonEmptyString(c.id) ?? "unknown"} at ${createdAt} by ${author}:`, body, "");
    });
  }

  const connectorSkills = asNonEmptyString(wake.connectorSkillInstructions);
  if (connectorSkills) {
    lines.push("", "## Assigned connector skills", connectorSkills);
  }

  const connInstructions = asNonEmptyString(asObject(wake.connectionInstructions).text);
  if (connInstructions) {
    lines.push("", connInstructions);
  }

  return lines.join("\n").trim();
}

export function buildPrompt(
  ctx: AdapterExecutionContext,
  config: Record<string, unknown>,
  env: Record<string, string>,
  options: { resumedSession?: boolean } = {},
): string {
  const context = asObject(ctx.context);
  const template = asNonEmptyString(config.promptTemplate) || ANTIGRAVITY_DEFAULT_PROMPT_TEMPLATE;
  const taskId =
    asNonEmptyString(context.taskId) ||
    asNonEmptyString(context.issueId) ||
    asNonEmptyString(asObject(context.paperclipWake).issue && asObject(asObject(context.paperclipWake).issue).id) ||
    asNonEmptyString(config.taskId) ||
    "";
  const taskTitle = asNonEmptyString(context.taskTitle) || asNonEmptyString(config.taskTitle) || "";
  const taskBody = asNonEmptyString(context.taskBody) || asNonEmptyString(config.taskBody) || "";
  const commentId =
    asNonEmptyString(context.commentId) ||
    asNonEmptyString(context.wakeCommentId) ||
    asNonEmptyString(config.commentId) ||
    "";
  const wakeReason = asNonEmptyString(context.wakeReason) || asNonEmptyString(config.wakeReason) || "";
  const agentName = ctx.agent?.name || "Antigravity Agent";
  const companyName = asNonEmptyString(context.companyName) || asNonEmptyString(config.companyName) || "";
  const projectName = asNonEmptyString(context.projectName) || asNonEmptyString(config.projectName) || "";

  let paperclipApiUrl =
    asNonEmptyString(config.paperclipApiUrl) ||
    env.PAPERCLIP_API_URL ||
    process.env.PAPERCLIP_API_URL ||
    "http://127.0.0.1:3100/api";
  if (!paperclipApiUrl.endsWith("/api")) {
    paperclipApiUrl = paperclipApiUrl.replace(/\/+$/, "") + "/api";
  }

  const fullTaskMarkdown =
    asNonEmptyString(context.paperclipTaskMarkdownAssignment) ||
    asNonEmptyString(context.paperclipTaskMarkdown) ||
    "";
  const compactTaskMarkdown =
    asNonEmptyString(context.paperclipTaskMarkdownAssignmentCompact) ||
    asNonEmptyString(context.paperclipTaskMarkdownCompact) ||
    fullTaskMarkdown;
  const communicationGuidance =
    options.resumedSession === true
      ? ""
      : joinPromptSections([
          asNonEmptyString(context.paperclipTaskCommunicationGuidance),
          asNonEmptyString(context.paperclipFreshSessionHandoffMarkdown),
        ]);
  const taskContextMarkdown =
    options.resumedSession === true
      ? compactTaskMarkdown
      : joinPromptSections([communicationGuidance, fullTaskMarkdown]);
  const sessionHandoffMarkdown = asNonEmptyString(context.paperclipSessionHandoffMarkdown) || "";
  const wakePrompt = renderWakePayloadSection(context.paperclipWake, {
    suppressIssueDescription: taskContextMarkdown.length > 0,
  });

  const vars: Record<string, unknown> = {
    agentId: ctx.agent?.id || "",
    agentName,
    companyId: ctx.agent?.companyId || "",
    companyName,
    runId: ctx.runId || "",
    agent: ctx.agent || {},
    company: { id: ctx.agent?.companyId || "", name: companyName },
    run: { id: ctx.runId || "", source: "on_demand" },
    context,
    taskId,
    taskTitle,
    taskBody,
    commentId,
    wakeReason,
    projectName,
    paperclipApiUrl,
    paperclipWakePrompt: wakePrompt,
    paperclipTaskMarkdown: fullTaskMarkdown,
    taskContext: fullTaskMarkdown,
    taskContextMarkdown,
    paperclipApiKeyEnv: "PAPERCLIP_API_KEY",
    paperclipRunIdEnv: "PAPERCLIP_RUN_ID",
  };

  const renderedTemplate = renderTemplate(renderConditionalSections(template, vars), vars);
  const paperclipKeys = Object.keys(env)
    .filter((k) => k.startsWith("PAPERCLIP_"))
    .sort();
  const envNote =
    paperclipKeys.length > 0
      ? `KyoubeAI runtime note: The following PAPERCLIP_* environment variables are set in your shell environment: ${paperclipKeys.join(", ")}.`
      : "";

  return joinPromptSections([
    wakePrompt,
    sessionHandoffMarkdown,
    taskContextMarkdown,
    renderedTemplate,
    envNote,
  ]);
}
