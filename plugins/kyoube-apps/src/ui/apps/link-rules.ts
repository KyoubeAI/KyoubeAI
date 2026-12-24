import { isSiteCovered } from "../../apps/bridge-rules.js";

/** The longest address `ui.openLink` takes. */
export const MAX_LINK_LENGTH = 2048;

/** An address the host is willing to open: normalised, so what the viewer is shown is what opens. */
export interface CleanLink {
  url: string;
  /** The host name alone, without a port: what a manifest's `links` names. */
  host: string;
  /** True when it is a page of this KyoubeAI. */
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
  return { ok: true, url: parsed.href, host: parsed.hostname, sameOrigin };
}

/** True when the manifest's `links` name this address's host, so it may open without asking. */
export const isLinkDeclared = (link: CleanLink, links: readonly string[]): boolean => isSiteCovered(link.host, links);
