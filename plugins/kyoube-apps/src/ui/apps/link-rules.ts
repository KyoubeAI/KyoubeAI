import { isSiteCovered } from "../../apps/bridge-rules.js";

/** The longest address `ui.openLink` takes, as given and as it would open (a character outside ASCII becomes up to nine). */
export const MAX_LINK_LENGTH = 2048;

/** An address the host is willing to open: normalised, so what the viewer is shown is what opens. */
export interface CleanLink {
  url: string;
  /** The host name alone, without a port: what a manifest's `links` names. */
  host: string;
  /** True when it is an address of this KyoubeAI: a page, a file or one of the server's own routes (`isUnaskedPage`). */
  sameOrigin: boolean;
}

const refused = (message: string) => ({ ok: false as const, message });

/**
 * The rules for an address an app asks to open (docs/apps.md, "Opening links"). `pageOrigin` is the
 * host page's own origin: a path starting with one `/` belongs to it, and only it may be other than
 * `https`, since an instance may itself be served over `http`.
 */
export function cleanLink(url: unknown, pageOrigin: string): ({ ok: true } & CleanLink) | { ok: false; message: string } {
  if (typeof url !== "string" || url.length === 0) return refused("openLink needs an address");
  if (url.length > MAX_LINK_LENGTH) return refused(`an address can be at most ${MAX_LINK_LENGTH} characters`);
  // The URL parser drops tabs and line breaks and reads a backslash as a slash, so neither is let in.
  if (/[\u0000-\u001f\u007f-\u009f\\]/.test(url)) return refused("an address must not hold control characters or backslashes");
  if (url.startsWith("//")) return refused("an address must not start with //; write https:// in full");
  let parsed: URL;
  try {
    // Only a path gets a base: anything else has to say where it goes by itself.
    parsed = url.startsWith("/") ? new URL(url, pageOrigin) : new URL(url);
  } catch {
    return refused("openLink needs an https address or a path that starts with /");
  }
  const sameOrigin = parsed.origin !== "null" && parsed.origin === pageOrigin;
  // `blob:` shares its page's origin, so the scheme is checked as well as the origin.
  const web = parsed.protocol === "https:" || (sameOrigin && parsed.protocol === "http:");
  if (!web) return refused("only https addresses can be opened");
  if (parsed.username !== "" || parsed.password !== "") return refused("an address must not carry a username or password");
  if (parsed.href.length > MAX_LINK_LENGTH) return refused(`an address can be at most ${MAX_LINK_LENGTH} characters once it is encoded`);
  return { ok: true, url: parsed.href, host: parsed.hostname, sameOrigin };
}

/** What the server answers itself under a name a company's prefix could also be: routes match in either case. */
const SERVER_ROOTS = new Set(["api", "mcp"]);

/**
 * The company's pages that only show something. A list of what may open, not of what may not: a page
 * can act by being opened (the core's New agent page makes an agent from what its address holds),
 * and a later core can bring another one.
 */
const READ_PAGES = new Set(["app-artifact", "artifacts", "data", "goals", "issues", "projects"]);

const UPLOADED_FILE_RE = /^\/api\/attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/content$/i;

/**
 * Which addresses of this KyoubeAI may open without asking: a page that only shows something
 * (`READ_PAGES`) in the company the app runs in (`company` is its prefix, null when not known), and
 * an uploaded file, which the server only reads out. Opening any other address here can act with the
 * viewer's sign-in: the assistant sign-in at `/mcp/oauth/authorize`, for one, fetches an address
 * given in its query and then shows a consent page. So those are always shown first, whatever the
 * manifest names. An instance reached under another name or port is another site to these rules.
 */
export function isUnaskedPage(url: string, company: string | null): boolean {
  const { pathname } = new URL(url);
  if (UPLOADED_FILE_RE.test(pathname)) return true;
  if (company === null || SERVER_ROOTS.has(company.toLowerCase())) return false;
  // An encoded dot, slash, backslash or percent sign, or an empty segment, can be another path to a proxy.
  if (/%(?:2e|2f|5c|25)/i.test(pathname) || pathname.includes("//")) return false;
  const [, prefix = "", page = ""] = pathname.toLowerCase().split("/");
  return prefix === company.toLowerCase() && READ_PAGES.has(page);
}

/** True when the manifest's `links` name this address's host, so it may open without asking. */
export const isLinkDeclared = (link: CleanLink, links: readonly string[]): boolean => isSiteCovered(link.host, links);
