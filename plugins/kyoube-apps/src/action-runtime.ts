import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { PluginPerformActionContext } from "@paperclipai/plugin-sdk/protocol";
import { paramReaders } from "@kyoube/plugin-kit/worker";
import { DataError } from "./data/errors.js";
import type { DataActor } from "./data/permissions.js";

/**
 * What the UI actions share, as tool-runtime.ts is for the tools: the actor and company rules, and
 * the readers of an action's params. Each domain registers its own actions (`register*Actions` in
 * data/, apps/, groups/, connections/ and decisions/), all through `actionRegistrar`.
 */

export type Params = Record<string, unknown>;

/**
 * Invariant (Ruling P2-R23): the actor is narrowed to "user" | "agent" from
 * the host-authenticated `context.actor` ONLY — never from `params` — and must
 * never produce `{ kind: "system" }` (see `systemActor()` in data/service.ts),
 * which grants unconditional schema access and is plugin-internal only.
 */
export function actorFromAction(context: PluginPerformActionContext): DataActor {
  const actor = context.actor;
  if (actor.type === "user" && actor.userId) return { kind: "user", id: actor.userId, runId: null };
  if (actor.type === "agent" && actor.agentId) return { kind: "agent", id: actor.agentId, runId: actor.runId ?? null };
  throw new DataError("forbidden", "data actions require a signed-in user or an agent run");
}

/**
 * The kit's readers of an action's params, refusing with DataError "invalid". `companyOf` is ruling
 * P2-R6: the host's company scope wins. A caller-supplied `companyId` is only a fallback for a
 * bridge call the host did not scope; when the host did scope the call, a different
 * `params.companyId` is a spoofing attempt, not a fallback, and is rejected outright.
 */
export const { str, optionalStr, companyOf } = paramReaders((message) => new DataError("invalid", message), { scopeMismatch: "companyId does not match the authorised company" });

export type ActionHandler = (companyId: string, actor: DataActor, params: Params) => Promise<unknown>;
export type RegisterAction = (key: string, fn: ActionHandler) => void;

/**
 * Registers UI actions (actor supplied by the host). The actor may be an agent as well as a person,
 * so the actions the guardrail covers take its `issueId` and `confirmationId` too; a person's call
 * carries neither and is never checked.
 */
export function actionRegistrar(ctx: PluginContext): RegisterAction {
  return (key, fn) => ctx.actions.register(key, async (params, context) => fn(companyOf(context, params), actorFromAction(context), params));
}
