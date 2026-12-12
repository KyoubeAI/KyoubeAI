import { ANTIGRAVITY_SIGN_IN, type MovedAgent } from "../antigravity-move.js";
import type { GroupsApplyReport, GuardReport } from "./api.js";

export interface Failure {
  step: "list" | "governance" | "guard" | "rules" | "groups" | "asklevels" | "tools" | "antigravity";
  agent?: string;
  error: string;
}

export interface CompanyReport {
  companyId: string;
  name: string;
  governance: "set" | "already" | "restored" | "failed";
  guard: GuardReport | null;
  /** Absent in reports saved before groups existed. */
  groups?: GroupsApplyReport | null;
  /**
   * The Kyoube tools step (plugin-tools.ts): "connected" when this pass made the company's
   * connection, "restored" when it brought back one a re-install of kyoube.apps archived,
   * "present" when it has one that is not archived (or one waiting to be brought back is still
   * live), "removed" when it has only archived ones (someone removed them; `kyoube doctor` names
   * the company), "plugin-absent" while kyoube.apps is not installed or not ready, "failed" with
   * the reason in `failures`. Null when the pass has no such step (`kyoube agent-rules off`);
   * absent in reports saved before core 2026.1207.0.
   */
  tools?: "connected" | "restored" | "present" | "removed" | "plugin-absent" | "failed" | null;
  /**
   * The Antigravity move (antigravity-move.ts): the agents this pass moved from KyoubeAI's retired
   * `antigravity_local` to the core's own Antigravity, terminated ones included, and how many agents
   * that are not terminated are on the core's Antigravity once it is done (which starts the runtime setup). Absent in a company with neither,
   * in `kyoube agent-rules off`, and in reports saved before 1.23. Agents it could not move are in
   * `failures`, and agents waiting for approval in `skipped`.
   */
  antigravity?: { moved: MovedAgent[]; agents: number };
  /** Agents whose AGENTS.md this pass wrote. */
  rulesUpdated: string[];
  /** Agents whose metadata this pass gave a new ask level. Absent in reports saved before agent questions. */
  askLevelsUpdated?: string[];
  skipped: Array<{ agent: string; reason: string }>;
  failures: Failure[];
  /** Writes this pass made to the core, for the summary and the smoke's idempotence check. */
  writes: number;
}

export interface PassReport {
  at: string;
  /** "groups": the group step alone, which is what a pass does while the rules are off (ruling R15). */
  mode: "apply" | "revert" | "groups";
  companies: CompanyReport[];
  /** Failures before any company was reached, such as listing the companies. */
  failures: Failure[];
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function failureLines(report: PassReport): string[] {
  const prefix = report.mode === "groups" ? "kyoube: user groups:" : "kyoube: agent rules:";
  const lines = report.failures.map((failure) => `${prefix} ${failure.step} failed: ${failure.error}`);
  for (const company of report.companies) {
    for (const failure of company.failures) {
      lines.push(`${prefix} ${company.name}${failure.agent ? ` / ${failure.agent}` : ""}: ${failure.step} failed: ${failure.error}`);
    }
  }
  return lines;
}

/**
 * One line for each company where this pass connected the Kyoube tools, or brought back a
 * connection of them that a re-install of kyoube.apps archived. Each happens once, so each line is
 * said once; a failure is in `failureLines`.
 */
export function toolsLines(report: PassReport): string[] {
  return report.companies.flatMap((company) => {
    if (company.tools === "connected") return [`kyoube: Kyoube tools connected in "${company.name}": every agent there can use them`];
    if (company.tools === "restored") return [`kyoube: Kyoube tools connection brought back in "${company.name}" as it was before kyoube.apps was re-installed`];
    return [];
  });
}

const names = (list: string[]) => list.join(", ");

/**
 * One line for each company where this pass moved agents from KyoubeAI's retired Antigravity adapter
 * to the core's: who moved (a terminated agent marked so), whose model changed (old -> new), and the
 * sign-in each needs before it runs again. An agent moves once, so each line is said once; a failure is in `failureLines`.
 */
export function antigravityLines(report: PassReport): string[] {
  return report.companies.flatMap((company) => {
    const moved = company.antigravity?.moved ?? [];
    if (moved.length === 0) return [];
    const changes = moved.filter((agent) => agent.modelChanged).map((agent) => agent.previousModel === null
      ? `${agent.name} named no model and is on ${agent.model}`
      : `The core's Antigravity has no model ${agent.previousModel}, so ${agent.name} is on ${agent.model}`);
    return [
      `kyoube: moved ${plural(moved.length, "agent", "agents")} in "${company.name}" from KyoubeAI's retired Antigravity adapter to the core's own Antigravity (Google Antigravity on the Harness / Runtime page): ${names(moved.map((agent) => (agent.terminated ? `${agent.name} (terminated)` : agent.name)))}. ` +
        (changes.length > 0 ? `${changes.join("; ")}. ` : "") +
        ANTIGRAVITY_SIGN_IN,
    ];
  });
}

/** One line per pass; it carries no time, so an unchanged watch loop can log it once. */
export function summarize(report: PassReport): string {
  const companies = plural(report.companies.length, "company", "companies");
  const changes = plural(report.companies.reduce((sum, company) => sum + company.writes, 0), "change", "changes");
  const failures = plural(failureLines(report).length, "failure", "failures");
  if (report.mode === "revert") return `kyoube: agent rules removed: ${companies}, ${changes}, ${failures}`;
  const skipped = report.companies.reduce((sum, company) => sum + company.skipped.length, 0);
  if (report.mode === "groups") return `kyoube: agent rules are off (KYOUBE_AGENT_RULES=off); Kyoube tools, Antigravity agents and user groups only: ${companies}, ${changes}, ${skipped} skipped, ${failures}`;
  const tests = report.companies.map((company) => company.guard?.selfTest.status);
  const selfTest = tests.includes("fail") ? "fail" : tests.includes("pass") ? "pass" : "not applicable";
  return `kyoube: agent rules: ${companies}, ${changes}, ${skipped} skipped, ${failures}; self-test ${selfTest}`;
}
