import { APP_SLUG_RE } from "../../apps/bridge-rules.js";
import { APPS_PAGE_ROUTE } from "../../apps/page-route.js";

/**
 * Where a running app is, and where it may send the person: the Apps page's own path, a task's
 * page, and the key of the mount an app's context belongs to.
 */

/**
 * `"/acme/app-artifact/sales-crm" → "sales-crm"`; the gallery (`null`) for
 * `/app-artifact` itself or any other path. The route segment is read by
 * position — host pathnames are always `/<companyPrefix>/<route>…` — rather
 * than by searching for the first matching segment, which would read the
 * company prefix on `/app-artifact/<slug>` and miss an app whose own slug is
 * the route name. The segment itself comes from `src/apps/page-route.ts`,
 * the same constant the manifest registers the page under.
 */
export function parseAppsPath(pathname: string): { slug: string | null } {
  const segments = pathname.split("/").filter(Boolean);
  if (segments[1] !== APPS_PAGE_ROUTE) return { slug: null };
  const slug = segments[2];
  return { slug: slug && APP_SLUG_RE.test(slug) ? slug : null };
}

/** The prefix of the company whose Apps page this is (`"/ACM/app-artifact/sales-crm" → "ACM"`), or null anywhere else. */
export function companyPrefixOf(pathname: string): string | null {
  const segments = pathname.split("/").filter(Boolean);
  return segments[1] === APPS_PAGE_ROUTE && /^[A-Za-z0-9_-]+$/.test(segments[0]!) ? segments[0]! : null;
}

/**
 * Exactly the two shapes the worker builds: `/<prefix>/issues/<identifier or id>` or `/issues/<uuid>`.
 * No dots, so no "." or ".." segment can turn into "//host" once the browser resolves it.
 */
const TASK_PAGE_RE = /^\/[A-Za-z0-9_-]{1,100}\/issues\/[A-Za-z0-9_-]{1,100}$|^\/issues\/[0-9a-f-]{36}$/;

/**
 * The task page `open` may navigate to, or null. The url comes from the worker (`/<prefix>/issues/
 * <identifier>`, or `/issues/<uuid>`), but it is about to steer the person's top window, so it is
 * held to a same-origin path anyway: "//host", "/\host" (which browsers read as "//host"), a
 * scheme or anything else that could leave the host is refused.
 */
export function taskPagePath(url: unknown): string | null {
  return typeof url === "string" && TASK_PAGE_RE.test(url) ? url : null;
}

/**
 * Which mount an app context belongs to: `"<companyId>:<slug>@<version>"`. `AppRunner` keys
 * the frame on it (ruling P4-R29), so a newly published version — or a
 * different app — is a new mount with its own nonce, load counter and budget,
 * while a re-render carrying the same published version keeps the mount it has.
 *
 * The context is `unknown` here on purpose: it is whatever `apps.runtime`
 * returned, read through the host bridge, and this module never assumes a shape
 * it has not checked. A context missing an app identity yields one stable key,
 * which is the same behaviour as any single mount.
 */
export function appMountKey(context: unknown): string {
  const shaped = context as { companyId?: unknown; app?: { slug?: unknown; version?: unknown } } | null | undefined;
  const app = shaped?.app;
  return `${String(shaped?.companyId)}:${String(app?.slug)}@${String(app?.version)}`;
}
