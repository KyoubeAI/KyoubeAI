import { isLinkDeclared, type CleanLink } from "./link-rules.js";

/** How long a link the viewer has to confirm waits before it is answered `declined`: inside the SDK's own 30 s call timeout, as for a save (download.ts). */
export const LINK_PROMPT_MS = 25_000;

/** The host page's own document, passed in so the open is testable without a DOM. */
export interface OpenEnv {
  document: { createElement(tag: "a"): HTMLAnchorElement; body: { appendChild(node: Node): unknown } };
}

/**
 * Opens a checked address in a new tab from the host page: the anchor is the host document's, so the
 * app frame's sandbox, which has no `allow-popups`, plays no part. The new tab gets no handle on
 * this page (`noopener`) and is not told where it came from (`noreferrer`).
 */
export function openInNewTab(url: string, env: OpenEnv): void {
  const anchor = env.document.createElement("a");
  anchor.href = url;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  anchor.style.display = "none";
  env.document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
}

/** The link waiting for the viewer, as the link bar shows it. */
export interface PendingLink { url: string; open(): void; dismiss(): void }

export interface LinkController {
  /** Opens now when the viewer just clicked and the address is this KyoubeAI's or declared; otherwise asks through `onPrompt`. Rejects as `Error("<code>: …")` with `declined`, `limit` or `disabled`. */
  request(link: CleanLink): Promise<void>;
  /** Rejects a waiting link as `disabled` and clears the bar. Not terminal, as for downloads. */
  dispose(): void;
}

/**
 * Decides, per link, whether it opens at once or the viewer is shown the address first. An address
 * can carry data out of the app, so only a site the person who published the app was shown, or this
 * KyoubeAI itself, skips the question; and then only just after a click, without which the browser
 * would block the new tab anyway.
 */
export function createLinkController(opts: {
  isActive: () => boolean;
  /** The published manifest's `links`, read late. */
  declared: () => readonly string[];
  open: (url: string) => void;
  onPrompt: (pending: PendingLink | null) => void;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}): LinkController {
  type Waiting = { resolve: () => void; reject: (error: Error) => void; timer: unknown };
  let waiting: Waiting | null = null;

  /** Ends `entry` once: a later Open, Dismiss, timeout or dispose for it finds it gone and does nothing. */
  const settle = (entry: Waiting, outcome: Error | null): void => {
    if (waiting !== entry) return;
    waiting = null;
    opts.clearTimeout(entry.timer);
    opts.onPrompt(null);
    if (outcome) entry.reject(outcome);
    else entry.resolve();
  };

  return {
    request(link) {
      if (waiting) return Promise.reject(new Error("limit: a link is already waiting for the viewer"));
      if (opts.isActive() && (link.sameOrigin || isLinkDeclared(link, opts.declared()))) {
        opts.open(link.url);
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const entry: Waiting = { resolve, reject, timer: null };
        waiting = entry;
        entry.timer = opts.setTimeout(() => { settle(entry, new Error("declined: the viewer did not open the link")); }, LINK_PROMPT_MS);
        opts.onPrompt({
          url: link.url,
          open: () => {
            if (waiting !== entry) return;
            opts.open(link.url);
            settle(entry, null);
          },
          dismiss: () => { settle(entry, new Error("declined: the viewer dismissed the link")); },
        });
      });
    },
    dispose() {
      if (waiting) settle(waiting, new Error("disabled: this app has stopped"));
    },
  };
}
