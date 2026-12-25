import { isLinkDeclared, type CleanLink } from "./link-rules.js";

/** How long the viewer has to confirm a link, from when its bar appears, before it is answered `declined`. */
export const LINK_PROMPT_MS = 25_000;

/** The longest a link waits in all: the 25 s a Save bar may be up before it (download.ts) and its own. Inside the SDK's 60 s for `ui.openLink`, so the host always answers first. */
export const LINK_WAIT_MS = 55_000;

/** How long Open does nothing after the bar appears, or after a press in that time: the bar takes the place of what was there, so a second click meant for that would land on it. */
export const OPEN_DELAY_MS = 1_000;

/** Longer than a browser lets a click count as "just now" (5 s in Chrome). */
export const HOST_INPUT_MS = 6_000;

/**
 * True when the viewer just clicked in the app. A click inside the frame activates the host page
 * too, and so does a click on the host page itself, on Dismiss or on what opened the app. The host
 * cannot see the first kind, but it sees every one of its own, so an activation soon after one of
 * those is taken to be that one.
 */
export const clickWasInApp = (active: boolean, now: number, hostInputAt: number): boolean => active && now - hostInputAt >= HOST_INPUT_MS;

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
export interface PendingLink {
  url: string;
  /** False until the bar has been there for a second (`OPEN_DELAY_MS`), while `open` only starts that second again. */
  ready: boolean;
  /** The bar calls this whenever it appears: Open's second and the viewer's 25 count from then, not from when the app asked. */
  shown(): void;
  /** The bar calls this when it goes away: a Save bar covers it, and the 25 seconds start again when it is back. */
  hidden(): void;
  open(): void;
  dismiss(): void;
}

export interface LinkController {
  /** Opens now when the viewer just clicked in the app and the address is declared or a page of the company; otherwise asks through `onPrompt`. Rejects as `Error("<code>: …")` with `declined`, `limit` or `disabled`. */
  request(link: CleanLink): Promise<void>;
  /** Rejects a waiting link as `disabled` and clears the bar. Not terminal, as for downloads. */
  dispose(): void;
}

/**
 * Decides, per link, whether it opens at once or the viewer is shown the address first. An address
 * can carry data out of the app, so only a site the person who published the app was shown, or a page
 * of the company the app runs in, skips the question; and then only just after a click in the app.
 * An address of this KyoubeAI is judged by `opensUnasked` alone: the manifest's `links`, `*`
 * included, are about other sites.
 */
export function createLinkController(opts: {
  isActive: () => boolean;
  /** The published manifest's `links`, read late. */
  declared: () => readonly string[];
  /** Which addresses of this KyoubeAI skip the question (`isUnaskedPage`). */
  opensUnasked: (url: string) => boolean;
  open: (url: string) => void;
  onPrompt: (pending: PendingLink | null) => void;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}): LinkController {
  type Waiting = { resolve: () => void; reject: (error: Error) => void; timer: unknown; prompt: unknown; delay: unknown };
  let waiting: Waiting | null = null;

  /** Ends `entry` once: a later Open, Dismiss, timeout or dispose for it finds it gone and does nothing. */
  const settle = (entry: Waiting, outcome: Error | null): void => {
    if (waiting !== entry) return;
    waiting = null;
    opts.clearTimeout(entry.timer);
    opts.clearTimeout(entry.prompt);
    opts.clearTimeout(entry.delay);
    opts.onPrompt(null);
    if (outcome) entry.reject(outcome);
    else entry.resolve();
  };

  return {
    request(link) {
      if (waiting) return Promise.reject(new Error("limit: a link is already waiting for the viewer"));
      if (opts.isActive() && (link.sameOrigin ? opts.opensUnasked(link.url) : isLinkDeclared(link, opts.declared()))) {
        opts.open(link.url);
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const entry: Waiting = { resolve, reject, timer: null, prompt: null, delay: null };
        waiting = entry;
        const unopened = (): void => { settle(entry, new Error("declined: the viewer did not open the link")); };
        const wait = (): void => {
          opts.clearTimeout(entry.delay);
          entry.delay = opts.setTimeout(() => { if (waiting === entry) show(true); }, OPEN_DELAY_MS);
        };
        const shown = (): void => {
          if (waiting !== entry) return;
          show(false);
          wait();
          opts.clearTimeout(entry.prompt);
          entry.prompt = opts.setTimeout(unopened, LINK_PROMPT_MS);
        };
        const hidden = (): void => {
          if (waiting !== entry) return;
          opts.clearTimeout(entry.prompt);
          opts.clearTimeout(entry.delay);
        };
        const show = (ready: boolean): void => {
          opts.onPrompt({
            url: link.url,
            ready,
            shown,
            hidden,
            open: () => {
              if (waiting !== entry) return;
              if (!ready) { wait(); return; }
              opts.open(link.url);
              settle(entry, null);
            },
            dismiss: () => { settle(entry, new Error("declined: the viewer dismissed the link")); },
          });
        };
        entry.timer = opts.setTimeout(unopened, LINK_WAIT_MS);
        show(false);
      });
    },
    dispose() {
      if (waiting) settle(waiting, new Error("disabled: this app has stopped"));
    },
  };
}
