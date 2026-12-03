import type { RegisterAction } from "../action-runtime.js";
import type { DecisionService } from "./service.js";

// Only the five settings are passed on: the host adds its own keys (`companyId`, and possibly
// others) to every action's params, and the service's schema is strict.
const DECISION_SETTING_KEYS = ["agents", "columns", "apps", "guardrail", "dailyCap"] as const;

/** The typed decisions settings page's actions (same actor rules; DecisionService checks the admin gate). */
export function registerDecisionActions(action: RegisterAction, deps: { decisionService: DecisionService }): void {
  const { decisionService } = deps;
  action("decisions.settings", (c, a) => decisionService.getSettings(c, a));
  action("decisions.set_settings", (c, a, p) => decisionService.setSettings(c, a,
    Object.fromEntries(DECISION_SETTING_KEYS.filter((key) => p[key] !== undefined).map((key) => [key, p[key]]))));
}
