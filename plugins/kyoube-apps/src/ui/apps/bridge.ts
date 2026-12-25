import { isKyoubeRequest, KYOUBE_PROTOCOL, type KyoubeRequest } from "@kyoube/app-sdk";
import { APP_SLUG_RE, CONNECTION_NAME_RE, MAX_TASK_INPUT_TEXT, MAX_TASK_INPUTS, QUESTION_KEY_RE, RUNTIME_METHODS, TASK_KEY_RE } from "../../apps/bridge-rules.js";
import { isPlainObject } from "@kyoube/plugin-kit/ui";
import { appErrorPayload } from "./app-errors.js";
import { cleanDownloadName, MAX_DOWNLOAD_BYTES, type DownloadFile } from "./download-rules.js";
import { cleanLink, type CleanLink } from "./link-rules.js";

export type RoutedRequest =
  | { kind: "hello" }
  | { kind: "data"; method: string; params: Record<string, unknown> }
  | { kind: "toast"; title: string; tone: string }
  | { kind: "openApp"; slug: string }
  | { kind: "download"; filename: string; mime: string; bytes: Uint8Array }
  | { kind: "openLink"; link: CleanLink }
  | { kind: "decide"; set: string; input: Record<string, unknown> }
  | { kind: "connection"; name: string; request: Record<string, unknown> }
  | { kind: "outcome"; decisionId: string; question: string; value: string | boolean }
  | { kind: "task"; op: TaskOp; params: Record<string, unknown> }
  | { kind: "taskOpen"; id: string }
  | { kind: "taskWatch"; id: string; on: boolean }
  | { kind: "reject"; code: string; message: string };

/** The task calls that become a plugin action (`apps.task_<op>`); open and watch are the host's own. */
export type TaskOp = "start" | "get" | "list" | "cancel";

// The slug, decision key, connection name, task key and task input rules, the data methods and the
// error codes are the worker's own, read from src/apps/bridge-rules.ts (which both sides import).

/** A task id: the issue's uuid, as the worker returns it. Nothing else can name a task. */
const TASK_ID_RE = /^[A-Za-z0-9-]{1,100}$/;
const MAX_ROW_ID = 100;
const MAX_TOAST_TITLE = 200;

/**
 * The data methods an app may reach: `RuntimeMethod` in
 * `src/apps/service.ts`. `isKyoubeRequest` has already checked the method
 * against the SDK's `ALLOWED_METHODS` by the time a request gets here, but
 * this is the app → host trust boundary: the router names the method it will
 * hand an action rather than deriving one by slicing an unvalidated string, so
 * an unknown method is rejected here instead of travelling to the worker.
 */
const DATA_METHODS: ReadonlySet<string> = new Set(RUNTIME_METHODS);

/**
 * Keys that mean something to the JavaScript object model rather than to the
 * data layer. `isKyoubeRequest` already fails closed on an own `__proto__` at
 * the top of `params` (ruling P3-R12), but `params` carries whole structures —
 * a `where` tree, a `patch`, a list of rows — that travel on into the query
 * compiler and the row coercer, so the same names are refused at every depth.
 */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
/** How deep the walk goes. Nothing an app legitimately sends is anywhere near this; anything deeper is refused unread. */
const MAX_PARAM_DEPTH = 32;

/**
 * The reason `params` may not be forwarded, or null when it may. Walks plain
 * objects and arrays only, to a bounded depth — and treats "too deep to check"
 * as a refusal, so burying a poisoned key is not a way past this.
 *
 * `getOwnPropertyNames` rather than `Object.keys`: a non-enumerable own key is
 * still an own key. The values are read by name only after the key itself has
 * been cleared, and a structured clone has no getters, so nothing here runs
 * app-supplied code.
 */
function unsafeParams(value: unknown, depth: number): string | null {
  if (depth > MAX_PARAM_DEPTH) return `params are nested more than ${MAX_PARAM_DEPTH} levels deep`;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const reason = unsafeParams(entry, depth + 1);
      if (reason) return reason;
    }
    return null;
  }
  if (!isPlainObject(value)) return null;
  const keys = Object.getOwnPropertyNames(value);
  for (const key of keys) {
    if (PROTOTYPE_KEYS.has(key)) return `params must not carry a "${key}" key`;
  }
  for (const key of keys) {
    const reason = unsafeParams(value[key], depth + 1);
    if (reason) return reason;
  }
  return null;
}

/**
 * The SDK's install handshake reuses `ui.toast` (it is posted before the host
 * has replied with anything, so it cannot use a method of its own); it asks for
 * the ready event, not a toast.
 *
 * It is recognised here rather than only inside `routeAppRequest` because the
 * handshake is the one request that is *not* charged to the frame's budget:
 * the SDK repeats it until an answer arrives (ruling P4-R29), and those repeats
 * must not eat the app's first twenty calls or trip the runaway stop.
 */
export function isAppHello(request: KyoubeRequest): boolean {
  return request.method === "ui.toast" && request.params.__hello === true;
}

const isTaskId = (value: unknown): value is string => typeof value === "string" && TASK_ID_RE.test(value);
const isRowId = (value: unknown): value is string => typeof value === "string" && value.length <= MAX_ROW_ID;

/**
 * `inputs` for a start: a plain object of at most 5 declared-looking names to a short string or a finite number.
 * These are the manifest's own ceilings (bridge-rules.ts): at most 5 declared, every one required, a text
 * value at most 200 characters. Anything past them could never be a valid start, so it is refused here
 * rather than carried to the worker.
 */
function taskInputsError(inputs: unknown): string | null {
  if (!isPlainObject(inputs)) return "task inputs must be an object";
  const names = Object.keys(inputs);
  if (names.length > MAX_TASK_INPUTS) return `a task takes at most ${MAX_TASK_INPUTS} inputs`;
  for (const name of names) {
    if (!TASK_KEY_RE.test(name)) return `"${name.slice(0, 40)}" is not a task input name`;
    const value = inputs[name];
    if (typeof value === "string" ? value.length > MAX_TASK_INPUT_TEXT : !(typeof value === "number" && Number.isFinite(value))) {
      return `task input "${name}" must be text of at most ${MAX_TASK_INPUT_TEXT} characters or a number`;
    }
  }
  return null;
}

/**
 * The `tasks.*` methods. Every branch builds a fresh `params` from the keys it checked, so nothing
 * the app adds alongside them travels on to the action.
 */
function routeTaskRequest(method: string, params: Record<string, unknown>): RoutedRequest {
  const invalid = (message: string): RoutedRequest => ({ kind: "reject", code: "invalid", message });
  switch (method) {
    case "tasks.start": {
      const { template, rowId, inputs } = params;
      if (typeof template !== "string" || !TASK_KEY_RE.test(template)) return invalid("tasks.start needs the key of a task template the manifest declares");
      if (rowId !== undefined && !isRowId(rowId)) return invalid(`rowId must be a string of at most ${MAX_ROW_ID} characters`);
      if (inputs !== undefined) {
        const reason = taskInputsError(inputs);
        if (reason) return invalid(reason);
      }
      return { kind: "task", op: "start", params: { template, ...(rowId !== undefined ? { rowId } : {}), ...(inputs !== undefined ? { inputs } : {}) } };
    }
    case "tasks.list": {
      const { template, rowId } = params;
      if (template !== undefined && (typeof template !== "string" || !TASK_KEY_RE.test(template))) return invalid("tasks.list: template must be the key of a task template");
      if (rowId !== undefined && !isRowId(rowId)) return invalid(`rowId must be a string of at most ${MAX_ROW_ID} characters`);
      return { kind: "task", op: "list", params: { ...(template !== undefined ? { template } : {}), ...(rowId !== undefined ? { rowId } : {}) } };
    }
    default: {
      const id = params.id;
      if (!isTaskId(id)) return invalid(`${method} needs a task id`);
      if (method === "tasks.get") return { kind: "task", op: "get", params: { id } };
      if (method === "tasks.cancel") return { kind: "task", op: "cancel", params: { id } };
      if (method === "tasks.open") return { kind: "taskOpen", id };
      if (method === "tasks.watch") return { kind: "taskWatch", id, on: true };
      if (method === "tasks.unwatch") return { kind: "taskWatch", id, on: false };
      return invalid(`unknown method "${method}"`);
    }
  }
}

/** `pageOrigin` is the host page's own origin, which `ui.openLink` reads a path against; without it only full addresses pass. */
export function routeAppRequest(request: KyoubeRequest, pageOrigin = ""): RoutedRequest {
  // Before the method is even looked at: whatever this turns out to be, these
  // params are not going anywhere.
  const unsafe = unsafeParams(request.params, 0);
  if (unsafe) return { kind: "reject", code: "invalid", message: unsafe };
  if (request.method === "ui.toast") {
    if (isAppHello(request)) return { kind: "hello" };
    const title = request.params.title;
    if (typeof title !== "string" || title.length === 0) return { kind: "reject", code: "invalid", message: "toast needs a title" };
    const tone = typeof request.params.tone === "string" ? request.params.tone : "info";
    return { kind: "toast", title: title.slice(0, MAX_TOAST_TITLE), tone };
  }
  if (request.method === "ui.openApp") {
    const slug = request.params.slug;
    if (typeof slug !== "string" || !APP_SLUG_RE.test(slug)) return { kind: "reject", code: "invalid", message: "openApp needs a valid slug" };
    return { kind: "openApp", slug };
  }
  if (request.method === "ui.download") {
    // Structured clone builds the array in this realm, so `instanceof` holds for the SDK's bytes;
    // `unsafeParams` passed over it above because a typed array is a leaf with no keys to poison.
    const { filename, bytes } = request.params;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return { kind: "reject", code: "invalid", message: "download needs the file's bytes" };
    if (bytes.byteLength > MAX_DOWNLOAD_BYTES) return { kind: "reject", code: "too_large", message: `a download can be at most ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB` };
    const name = cleanDownloadName(filename);
    if (!name.ok) return { kind: "reject", code: "invalid", message: name.message };
    return { kind: "download", filename: name.filename, mime: name.mime, bytes };
  }
  if (request.method === "ui.openLink") {
    const link = cleanLink(request.params.url, pageOrigin);
    if (!link.ok) return { kind: "reject", code: "invalid", message: link.message };
    return { kind: "openLink", link: { url: link.url, host: link.host, sameOrigin: link.sameOrigin } };
  }
  if (request.method === "decisions.decide") {
    const { set, input } = request.params;
    if (typeof set !== "string" || !QUESTION_KEY_RE.test(set)) return { kind: "reject", code: "invalid", message: "decide needs the name of a decision set the manifest declares" };
    if (!isPlainObject(input)) return { kind: "reject", code: "invalid", message: "decide needs { rowId } or { values }" };
    return { kind: "decide", set, input };
  }
  if (request.method === "decisions.outcome") {
    const { decisionId, question, value } = request.params;
    if (typeof decisionId !== "string" || typeof question !== "string" || !QUESTION_KEY_RE.test(question) || (typeof value !== "string" && typeof value !== "boolean")) {
      return { kind: "reject", code: "invalid", message: "decideOutcome needs a decisionId, a question key, and a string or boolean value" };
    }
    return { kind: "outcome", decisionId, question, value };
  }
  if (request.method === "connections.call") {
    const { name, request: raw } = request.params;
    if (typeof name !== "string" || !CONNECTION_NAME_RE.test(name)) return { kind: "reject", code: "invalid", message: "connections.call needs the name of a connection the manifest declares" };
    if (raw !== undefined && !isPlainObject(raw)) return { kind: "reject", code: "invalid", message: "the connection request must be an object" };
    return { kind: "connection", name, request: raw ?? {} };
  }
  if (request.method.startsWith("tasks.")) return routeTaskRequest(request.method, request.params);
  const method = request.method.startsWith("data.") ? request.method.slice("data.".length) : "";
  if (!DATA_METHODS.has(method)) return { kind: "reject", code: "invalid", message: `unknown method "${request.method}"` };
  return { kind: "data", method, params: request.params };
}

// ---- the app → host message bridge -------------------------------------
// `AppRunner` owns the iframe and the listener; everything a message does is
// decided here, so the source gate, the protocol gate, the id echo, and the
// reply shapes are testable without a DOM (and without the built SDK bundle).

/** The subset of `MessageEvent` the bridge reads. */
export interface AppMessageEvent { source: unknown; data: unknown }
/** The subset of `Window` the bridge posts to. */
export interface AppMessageTarget { postMessage(message: unknown, targetOrigin: string): void }

/** Why a runner stopped. Each has its own notice (`stopNotice`); all three are terminal for the mount. */
export type StopReason = "navigated" | "nonce" | "budget";

/** How many nonce mismatches this mount tolerates before it is killed (ruling P4-R18). */
const MAX_NONCE_MISMATCHES = 3;

/**
 * What one frame may spend (ruling P4-R20). The window slides: each call is
 * remembered by its own timestamp and forgotten `windowMs` later, so a busy app
 * is throttled to a rate rather than being cut off until some tick.
 *
 * `requests` covers every *request* the frame sends except the handshake —
 * ruling P4-R29: one the host goes on to refuse as invalid (a toast with no
 * title, an unusable slug) costs it the same listener, the same routing and the
 * same reply as a good one, so it is charged like one, and a loop of them trips
 * the runaway stop exactly as a loop of valid calls does. What is *not* charged
 * is a message `handleAppMessage` never acts on: `isKyoubeRequest` drops
 * anything malformed or naming a method outside the SDK's surface, and the
 * guard drops anything without this mount's nonce (three of those stop the
 * runner on their own). Nothing is spent on them because nothing is done about
 * them — and a page cannot stop another window posting to it in any case.
 * `toasts` is an additional, smaller ceiling on the one call that puts
 * something on the viewer's screen. `decisions` is a third ceiling, like `toasts`: each typed
 * decision spends one provider request from the company's daily cap, so a frame may ask at most
 * ten per window. A decision also takes one of the 60 requests; a reported outcome takes only that.
 * `connections` is a fourth ceiling: each call reaches an external service, so thirty per window,
 * on top of the 60.
 * `taskStarts` is a fifth: each start hands an agent work (and spends its budget), so five per window,
 * on top of the 60 and of the worker's own ten a minute per viewer. `watches` is not a rate but a
 * ceiling on the tasks the host polls for one frame at once, and `openMs` the gap between two task
 * opens — each takes the person's whole window somewhere else.
 * `downloads` is a sixth rate: each one puts a file on the viewer's disk (or a Save bar on their
 * screen), so three per window, on top of the 60.
 * `links` is a seventh: each one opens a tab (or a bar asking to), so five per window, on top of the 60.
 *
 * The numbers are deliberately far above what a hand-written UI does and far
 * below what a loop does: 60 requests in 10 s is six a second — more than any
 * render pass, list refresh or form submit needs — and five toasts in 10 s is
 * already more notification than a person can read. `limitedWindows` is the
 * patience: an app that keeps hitting the ceiling for three windows running is
 * not busy, it is looping, and is stopped rather than served forever.
 */
export const APP_BUDGET = { windowMs: 10_000, requests: 60, toasts: 5, decisions: 10, connections: 30, taskStarts: 5, downloads: 3, links: 5, watches: 10, openMs: 10_000, limitedWindows: 3 } as const;

type SpendKind = "request" | "toast" | "decision" | "connection" | "taskStart" | "download" | "link";

/** Each spend kind's ceiling per window. */
const SPEND_MAX: Readonly<Record<SpendKind, number>> = {
  request: APP_BUDGET.requests,
  toast: APP_BUDGET.toasts,
  decision: APP_BUDGET.decisions,
  connection: APP_BUDGET.connections,
  taskStart: APP_BUDGET.taskStarts,
  download: APP_BUDGET.downloads,
  link: APP_BUDGET.links,
};

/** What a call its own budget refuses is told (`answer` in `handleAppMessage`); a toast over its budget is dropped instead. */
const OVER_BUDGET = {
  download: "limit: too many downloads",
  link: "limit: too many links",
  decision: "limit: too many decisions",
  connection: "limit: too many connection calls",
  taskStart: "limit: too many task starts",
} as const satisfies Partial<Record<SpendKind, string>>;

/**
 * The per-mount state the bridge keeps for one running app: the handshake
 * nonce it must see on every request, the call budgets, and the strike counts
 * that kill the runner. `handleAppMessage` is otherwise a pure function of its
 * arguments — this is the one thing it has to remember between messages, so
 * the runner makes one guard per mount (keyed on the source, like the nonce
 * and the load counter) and hands it in.
 */
export interface AppGuard {
  /** True when `nonce` is this mount's. A mismatch is counted, and the third one stops the runner. */
  accepts(nonce: unknown): boolean;
  /** True when this call fits the frame's budget. A refusal is counted; three limited windows running stop the runner. */
  spend(kind: SpendKind): boolean;
  /** True the first time this mount sees a connection answer `disabled`, so the person is told once. */
  firstDisabled(name: string): boolean;
  /** True when `id` is watched now or may be: at most `APP_BUDGET.watches` live at once; an id already watched takes no second slot. */
  watchStart(id: string): boolean;
  /** Frees `id`'s slot — the app unwatched it, or the host's watcher ended it. Idempotent. */
  watchEnd(id: string): void;
  /** True when no task was opened in the last `APP_BUDGET.openMs`; a true answer counts as an open. */
  openAllowed(): boolean;
  /** The reason this runner stopped, or null while it is still running. */
  stopped(): StopReason | null;
  /** Records a stop the runner decided on itself (a second frame load). Idempotent. */
  stop(reason: StopReason): void;
}

export function createAppGuard(nonce: string, opts: { onStop: (reason: StopReason) => void; now?: () => number }): AppGuard {
  const now = opts.now ?? Date.now;
  let mismatches = 0;
  let reason: StopReason | null = null;
  // The calls still inside the window, oldest first; never longer than the
  // budget itself, because a call over the ceiling is refused rather than kept.
  const spent: Record<SpendKind, number[]> = { request: [], toast: [], decision: [], connection: [], taskStart: [], download: [], link: [] };
  const disabledSeen = new Set<string>();
  const watched = new Set<string>();
  let lastOpen: number | null = null;
  // The start of the window the last refusal fell in, and how many windows in a
  // row have had one.
  let limitedAt: number | null = null;
  let limitedRun = 0;

  const stop = (next: StopReason): void => {
    // Once only: the runner tears down on the first stop, and a second call
    // (from a message that raced it) must not re-run that teardown.
    if (reason !== null) return;
    reason = next;
    opts.onStop(next);
  };

  /**
   * One refusal. Refusals inside one window count once — an app that overshoots
   * by one call and one that overshoots by a thousand have both simply hit the
   * ceiling — and the run continues only while each limited window is followed
   * by the next (hence `2 * windowMs`: a refusal further out than that has a
   * clear window between it and the last, so the app was not being limited
   * throughout).
   */
  const refused = (at: number): void => {
    if (limitedAt !== null && at - limitedAt < APP_BUDGET.windowMs) return;
    limitedRun = limitedAt !== null && at - limitedAt < 2 * APP_BUDGET.windowMs ? limitedRun + 1 : 1;
    limitedAt = at;
    if (limitedRun >= APP_BUDGET.limitedWindows) stop("budget");
  };

  return {
    accepts(candidate: unknown): boolean {
      // A plain comparison, deliberately: the nonce is not a secret compared
      // against attacker-chosen input over a timing-observable channel — it is
      // a value only code the SDK installed in can know, and three wrong
      // guesses end the frame long before timing could tell anyone anything.
      if (typeof candidate === "string" && candidate === nonce) return true;
      mismatches += 1;
      if (mismatches >= MAX_NONCE_MISMATCHES) stop("nonce");
      return false;
    },
    firstDisabled(name: string): boolean {
      if (disabledSeen.has(name)) return false;
      disabledSeen.add(name);
      return true;
    },
    watchStart(id: string): boolean {
      if (watched.has(id)) return true;
      if (watched.size >= APP_BUDGET.watches) return false;
      watched.add(id);
      return true;
    },
    watchEnd(id: string): void {
      watched.delete(id);
    },
    openAllowed(): boolean {
      const at = now();
      if (lastOpen !== null && at - lastOpen < APP_BUDGET.openMs) return false;
      lastOpen = at;
      return true;
    },
    spend(kind: SpendKind): boolean {
      const at = now();
      const times = spent[kind];
      const max = SPEND_MAX[kind];
      while (times.length > 0 && at - times[0]! >= APP_BUDGET.windowMs) times.shift();
      if (times.length >= max) {
        refused(at);
        return false;
      }
      times.push(at);
      return true;
    },
    stopped: () => reason,
    stop,
  };
}

/** What the runner shows in place of the frame once it has stopped. */
export function stopNotice(reason: StopReason): string {
  switch (reason) {
    case "navigated": return "This app navigated away and was stopped. Reload the page to start it again.";
    case "nonce": return "This app sent messages that did not come from its own runtime and was stopped. Reload the page to start it again.";
    case "budget": return "This app made too many requests and was stopped. Reload the page to start it again.";
  }
}

export interface AppBridgeCallbacks {
  /** The context handed to the app on the ready event; read late so it is never stale. */
  context: () => unknown;
  onData: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  onToast: (title: string, tone: string) => void;
  onOpenApp: (slug: string) => void;
  /** A typed decision (`apps.decide`). Absent, the app is told decisions are not available here. */
  onDecide?: (set: string, input: Record<string, unknown>) => Promise<unknown>;
  /** A call to a declared external API (`apps.connection_call`). Absent, the app is told connections are not available here. */
  onConnection?: (name: string, request: Record<string, unknown>) => Promise<unknown>;
  /** What the person chose in a review lane (`apps.decision_outcome`). */
  onDecisionOutcome?: (decisionId: string, question: string, value: string | boolean) => Promise<unknown>;
  /** `apps.task_<op>` with the routed params. Absent, the app is told tasks are not available here. */
  onTask?: (op: TaskOp, params: Record<string, unknown>) => Promise<unknown>;
  /** Takes the person to the task's page (after `get`, and only to a host path — see `taskPagePath` in app-paths.ts). */
  onTaskOpen?: (id: string) => Promise<void>;
  /** Starts (`on`) or stops the host's poll of one task for this frame; `AppRunner` owns the `TaskWatcher`. */
  onWatch?: (id: string, on: boolean) => void;
  /** Saves a file the router accepted (`ui.download`); `AppRunner` saves at once or asks the viewer first. Absent, the app is told downloads are not available here. */
  onDownload?: (file: DownloadFile) => Promise<void>;
  /** The host page's own origin, which `ui.openLink` reads a path against (`link-rules.ts`). */
  pageOrigin?: string;
  /** Opens an address the router accepted (`ui.openLink`); `AppRunner` opens it at once or asks the viewer first. Absent, the app is told links are not available here. */
  onOpenLink?: (link: CleanLink) => Promise<void>;
  /** False once the runner has torn down, or once the app navigated its frame — nothing runs after that. */
  isLive: () => boolean;
  /** This mount's nonce and strike count (ruling P4-R18). */
  guard: AppGuard;
}

/**
 * Target origin `"*"` is the only value that can work: the sandboxed frame has
 * an opaque origin, which never matches a concrete target origin and cannot be
 * named. It is safe to widen because `target` is the app's own window — not an
 * arbitrary recipient — and carries only what that app asked for.
 */
const FRAME_ORIGIN = "*";

/**
 * Announces the app's context. Idempotent on the SDK side, so it may be sent
 * more than once — the SDK repeats its hello until one arrives (ruling P4-R29),
 * so more than one answer is the normal case rather than an edge one.
 *
 * The only caller is `handleAppMessage`'s hello branch, and that is the ruling:
 * the context (companyId, the viewer's id and level, the app's declared tables)
 * goes to the frame only in answer to a request carrying this mount's nonce.
 * Nothing announces it on a timer, on a load, or on a render — none of those
 * can tell whose document is in the frame.
 */
function postAppReady(target: AppMessageTarget, context: unknown): void {
  target.postMessage({ kyoube: KYOUBE_PROTOCOL, event: "ready", context }, FRAME_ORIGIN);
}

/**
 * A watched task changed (`kyoube.tasks.watch`). Like the ready event it goes only to the app's own
 * window — the runner calls this with its frame's `contentWindow`, and only while the runner is live
 * — and carries only a task the app itself asked to watch, read through the same action as `get`.
 */
export function postTaskEvent(target: AppMessageTarget, task: Record<string, unknown>): void {
  target.postMessage({ kyoube: KYOUBE_PROTOCOL, event: "task", task }, FRAME_ORIGIN);
}

/**
 * Handles one `message` event from a running app. Four gates before anything
 * is trusted: the message must come from *this* app's frame (any other frame,
 * the opener, or a same-page script posting to `window` is dropped), it must be
 * a well-formed request for a method the SDK allows — `isKyoubeRequest` also
 * fails closed on an own `__proto__` key (ruling P3-R12) — the runner must
 * still be live, and the request must carry *this mount's* nonce.
 *
 * The liveness gate is checked before any callback runs, not only before a
 * reply (ruling P3-R18): a nested browsing context keeps the same WindowProxy
 * across navigations, so `event.source === target` still holds for a document
 * the app navigated *itself* to. The runner marks itself dead on that second
 * load, and from then on no message may reach `onData` (which would run under
 * the viewer's identity), `onToast`, `onOpenApp`, or the context announcement.
 *
 * The nonce gate (ruling P4-R18) closes the same hole from the other side, for
 * the window between the navigation and the runner's `load` handler: only code
 * the SDK was installed alongside can name this mount's nonce, so an arriving
 * document has nothing the bridge will act on. A mismatch is answered with
 * silence rather than an error — a sender that is not this app's runtime is
 * told nothing about why — and the third one kills the runner.
 *
 * The context announcement lives here and nowhere else (ruling P4-R29): the
 * `hello` branch is the *only* thing that posts it, so it is only ever sent to
 * a sender that proved it knows this mount's nonce.
 */
export async function handleAppMessage(event: AppMessageEvent, target: AppMessageTarget | null, callbacks: AppBridgeCallbacks): Promise<void> {
  if (!target || event.source !== target) return;
  const data = event.data;
  if (!isKyoubeRequest(data)) return;
  if (!callbacks.isLive()) return;
  if (!callbacks.guard.accepts(data.nonce)) return;
  const request: KyoubeRequest = data;
  const reply = (body: Record<string, unknown>) => {
    if (!callbacks.isLive()) return;
    target.postMessage({ kyoube: KYOUBE_PROTOCOL, id: request.id, ...body }, FRAME_ORIGIN);
  };
  // Ruling P4-R29: charged before the request is routed, so what it *turns out*
  // to be cannot change what it costs. A request refused as invalid, an
  // `openApp`, and a valid query all take one slot; only the handshake is free,
  // because the SDK repeats it until it is answered. Over budget, the app is
  // told so in its own error vocabulary — `limit` is a code the SDK already
  // surfaces and an app already handles, so a throttled call is one it can back
  // off from.
  //
  // A message that is not a *request* never gets this far: `isKyoubeRequest`
  // above drops anything malformed, or naming a method outside the SDK's
  // surface, without a callback and without a reply. Nothing is charged for it
  // because nothing is done about it — the budget bounds the work the host
  // performs, and a page cannot stop another window posting to it in any case.
  if (!isAppHello(request) && !callbacks.guard.spend("request")) {
    reply({ error: { code: "limit", message: "limit: too many requests" } });
    return;
  }
  /**
   * Every branch that runs a callback answers through here, in one order: the branch's own budget
   * (`spendKind`, refused with `limit`), then whether this runner offers the call at all (`run`
   * absent: `disabled`, naming `unavailable`), then the call, whose value is the reply's result and
   * whose throw is the app's error (`appErrorPayload`, handed to `onError` first). Nothing a callback
   * throws goes unanswered: a reply the app never gets would hang its promise until the SDK's own
   * timeout (`callTimeoutMs`). `reply` no-ops if the runner unmounted while a call was in flight, so a late
   * resolution cannot post into a discarded frame.
   */
  const answer = async (
    spendKind: keyof typeof OVER_BUDGET | null,
    run: (() => unknown) | undefined,
    unavailable = "",
    onError?: (payload: { code: string; message: string }) => void,
  ): Promise<void> => {
    if (spendKind !== null && !callbacks.guard.spend(spendKind)) {
      reply({ error: { code: "limit", message: OVER_BUDGET[spendKind] } });
      return;
    }
    if (!run) {
      reply({ error: { code: "disabled", message: `disabled: ${unavailable} are not available here` } });
      return;
    }
    try {
      reply({ result: await run() });
    } catch (error) {
      const payload = appErrorPayload(error);
      onError?.(payload);
      reply({ error: payload });
    }
  };
  const routed = routeAppRequest(request, callbacks.pageOrigin);
  switch (routed.kind) {
    case "hello":
      if (callbacks.isLive()) postAppReady(target, callbacks.context());
      return;
    case "reject":
      reply({ error: { code: routed.code, message: routed.message } });
      return;
    case "toast":
      // An over-budget toast is dropped, not refused: the app is still answered
      // (a reply it never gets would hang its promise until the SDK's own 30 s
      // timeout), it simply does not reach the viewer's screen.
      return answer(null, () => {
        if (callbacks.guard.spend("toast")) callbacks.onToast(routed.title, routed.tone);
        return null;
      });
    case "openApp":
      return answer(null, () => {
        callbacks.onOpenApp(routed.slug);
        return null;
      });
    case "download": {
      const onDownload = callbacks.onDownload;
      return answer("download", onDownload && (async () => {
        await onDownload({ filename: routed.filename, mime: routed.mime, bytes: routed.bytes });
        return null;
      }), "downloads");
    }
    case "openLink": {
      const onOpenLink = callbacks.onOpenLink;
      return answer("link", onOpenLink && (async () => {
        await onOpenLink(routed.link);
        return null;
      }), "links");
    }
    case "decide": {
      const onDecide = callbacks.onDecide;
      return answer("decision", onDecide && (() => onDecide(routed.set, routed.input)), "typed decisions");
    }
    case "connection": {
      const onConnection = callbacks.onConnection;
      return answer("connection", onConnection && (() => onConnection(routed.name, routed.request)), "connections", (payload) => {
        // Once per connection per mount: an app that polls a switched-off connection must not flood the screen.
        if (payload.code === "disabled" && callbacks.guard.firstDisabled(routed.name)) callbacks.onToast(`The ${routed.name} connection is turned off.`, "warn");
      });
    }
    case "outcome": {
      const onDecisionOutcome = callbacks.onDecisionOutcome;
      return answer(null, onDecisionOutcome && (() => onDecisionOutcome(routed.decisionId, routed.question, routed.value)), "typed decisions");
    }
    case "task": {
      const onTask = callbacks.onTask;
      return answer(routed.op === "start" ? "taskStart" : null, onTask && (() => onTask(routed.op, routed.params)), "app tasks");
    }
    case "taskOpen": {
      if (!callbacks.guard.openAllowed()) {
        reply({ error: { code: "limit", message: "limit: one task open per 10 seconds" } });
        return;
      }
      const onTaskOpen = callbacks.onTaskOpen;
      return answer(null, onTaskOpen && (async () => {
        await onTaskOpen(routed.id);
        return null;
      }), "app tasks");
    }
    case "taskWatch": {
      const onWatch = callbacks.onWatch;
      // The ceiling is checked only where a watch could start; a runner without watches says so first.
      if (onWatch && routed.on && !callbacks.guard.watchStart(routed.id)) {
        reply({ error: { code: "limit", message: `limit: at most ${APP_BUDGET.watches} watched tasks at once` } });
        return;
      }
      // The polls that follow a watch are the host's, outside this budget; the watcher ends them on its
      // own at a final status or after 30 minutes, and the runner ends them all when it stops.
      return answer(null, onWatch && (() => {
        if (!routed.on) callbacks.guard.watchEnd(routed.id);
        onWatch(routed.id, routed.on);
        return null;
      }), "app tasks");
    }
    case "data":
      return answer(null, () => callbacks.onData(routed.method, routed.params));
  }
}
