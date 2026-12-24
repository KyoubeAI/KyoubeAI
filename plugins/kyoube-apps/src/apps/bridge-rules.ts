/**
 * The rules both ends of the app bridge apply to what a running app sends: the worker, which owns
 * each rule, and the page's bridge (src/ui/apps/bridge.ts), which refuses a request that breaks one
 * before it travels to the worker. Both read them from here, so the two sides cannot drift apart.
 *
 * This module has no imports on purpose, like page-route.ts beside it: the manifest, the worker,
 * the UI bundle and the tests all read it, and the UI must not reach the worker's modules.
 */

/** An app's slug (apps/manifest.ts). */
export const APP_SLUG_RE = /^[a-z][a-z0-9-]{1,48}$/;
/** A typed question's key, and so a decision set's name (decisions/contract.ts). */
export const QUESTION_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
/** An external API connection's name (connections/config.ts). */
export const CONNECTION_NAME_RE = /^[a-z][a-z0-9_-]{0,39}$/;
/** A task template's key, and a task input's name (apps/manifest.ts). */
export const TASK_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
/** How many inputs one task template may declare (apps/manifest.ts); every one is required. */
export const MAX_TASK_INPUTS = 5;
/** The longest text a task's text input may declare, and the length one that declares none takes (apps/manifest.ts). */
export const MAX_TASK_INPUT_TEXT = 200;
/** The data methods a running app may call (`apps.data`, apps/service.ts). */
export const RUNTIME_METHODS = ["query", "get", "count", "describe", "insert", "update", "delete"] as const;
/** Every code a `DataError` carries (`DataErrorCode`, data/errors.ts; tests/unit/bridge-rules.spec.ts holds the two together). */
export const DATA_ERROR_CODES = [
  "invalid", "forbidden", "not_found", "conflict", "limit",
  "disabled", "budget_exceeded", "too_large", "provider_rejected", "provider_unavailable", "timeout",
  "held", "rejected_by_person", "guardrail_context_required",
] as const;
/**
 * Whether a manifest's `links` take in `site`: a link's host name (the page, deciding whether to ask
 * the viewer), or another entry of `links` (the worker, deciding whether a version names a new site).
 * An entry is a host name, `*.example.com` (its subdomains, never the bare name) or `*` (any site).
 */
export function isSiteCovered(site: string, links: readonly string[]): boolean {
  return links.some((entry) => entry === "*" || entry === site || (entry.startsWith("*.") && site.endsWith(entry.slice(1))));
}
