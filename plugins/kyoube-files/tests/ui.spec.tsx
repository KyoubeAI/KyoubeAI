// @vitest-environment happy-dom
import { Profiler, act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectFiles } from "../src/ui/ProjectFiles.js";
import { ProjectFilesTab } from "../src/ui/ProjectFilesTab.js";
import { GlobalFilesButton, issueRefFromPath, TaskFilesPanel } from "../src/ui/GlobalFilesButton.js";
import { filesTabPath, ProjectSidebarItem } from "../src/ui/ProjectSidebarItem.js";
import { bridgeErrorMessage, formatBytes } from "@kyoube/plugin-kit/ui";
import { breadcrumbs, bytesToBase64, formatWhen, imageTypeOf, isMarkdown, joinPath, lineEndingOf, parentOf, startsAsRasterImage, toEditorText, withLineEnding } from "../src/ui/format.js";
import { errorCodeFrom, errorText } from "../src/ui/error-code.js";

type BridgeGlobal = typeof globalThis & { __paperclipPluginBridge__?: { sdkUi?: Record<string, unknown> } };

function installBridge(pathname = "/acme/projects/p1") {
  (globalThis as BridgeGlobal).__paperclipPluginBridge__ = {
    sdkUi: {
      useHostContext: () => ({ companyId: "c1", companyPrefix: "acme", projectId: "p1", entityId: "p1", entityType: "project", userId: "u1" }),
      useHostLocation: () => ({ pathname, search: "", hash: "" }),
      useHostNavigation: () => ({
        resolveHref: (to: string) => `/acme${to}`,
        navigate: () => {},
        linkProps: (to: string) => ({ href: `/acme${to}`, onClick: () => {} }),
      }),
      usePluginAction: () => async () => ({}),
      usePluginToast: () => () => null,
    },
  };
}

afterEach(() => { delete (globalThis as BridgeGlobal).__paperclipPluginBridge__; });

describe("ProjectSidebarItem", () => {
  it("links to the project's Files tab using the host's route ref, falling back to the id", () => {
    installBridge();
    const context = { companyId: "c1", companyPrefix: "acme", projectId: "p1", entityId: "p1", entityType: "project" as const, userId: "u1", projectRef: "PRJ" };
    const html = renderToStaticMarkup(createElement(ProjectSidebarItem, { context }));
    expect(html).toContain(`href="/acme/projects/PRJ?tab=plugin%3Akyoube.files%3Aproject-files"`);
    expect(html).toContain("Files");
    const { projectRef: _omit, ...withoutRef } = context;
    expect(renderToStaticMarkup(createElement(ProjectSidebarItem, { context: withoutRef }))).toContain("/projects/p1?tab=");
  });
  it("builds the tab path with the manifest's ids", () => {
    expect(filesTabPath("a b")).toBe("/projects/a%20b?tab=plugin%3Akyoube.files%3Aproject-files");
  });
});

describe("ProjectFilesTab", () => {
  it("renders its loading state before the access call answers", () => {
    installBridge();
    const context = { companyId: "c1", companyPrefix: "acme", projectId: "p1", entityId: "p1", entityType: "project", userId: "u1" };
    expect(renderToStaticMarkup(createElement(ProjectFilesTab, { context }))).toContain("Loading");
  });
});

describe("GlobalFilesButton", () => {
  it("recognises task pages by route", () => {
    expect(issueRefFromPath("/BAP/issues/BAP-12")).toBe("BAP-12");
    expect(issueRefFromPath("/BAP/issues/BAP-12/")).toBe("BAP-12");
    expect(issueRefFromPath("/issues/3f2c0b8e-1111-4222-8333-444455556666")).toBe("3f2c0b8e-1111-4222-8333-444455556666");
    expect(issueRefFromPath("/BAP/issues/BAP%2D9")).toBe("BAP-9");
    expect(issueRefFromPath("/BAP/projects/x/issues/all")).toBeNull();
    expect(issueRefFromPath("/BAP/issues")).toBeNull();
    expect(issueRefFromPath("/BAP/dashboard")).toBeNull();
  });
  it("renders nothing until a task's project is located, and nothing at all off task pages", () => {
    installBridge("/acme/dashboard");
    const context = { companyId: "c1", companyPrefix: "acme", projectId: null, entityId: null, entityType: null, userId: "u1" };
    expect(renderToStaticMarkup(createElement(GlobalFilesButton, { context }))).toBe("");
    installBridge("/acme/issues/ACME-1");
    // Effects do not run in a static render, so the locate call has not answered: no icon yet.
    expect(renderToStaticMarkup(createElement(GlobalFilesButton, { context }))).toBe("");
  });
  it("docks a panel with the project's files and a close control", () => {
    installBridge();
    const html = renderToStaticMarkup(createElement(TaskFilesPanel, { projectId: "p1", projectName: "Onboarding", onClose: () => {} }));
    expect(html).toContain('aria-label="Project files"');
    expect(html).toContain("Onboarding");
    expect(html).toContain('aria-label="Close project files"');
    expect(html).toContain("Loading");
  });
  it("places itself with inline styles: the core's stylesheet has no top-12 or w-[min(34rem,100vw)] rule", () => {
    installBridge();
    const html = renderToStaticMarkup(createElement(TaskFilesPanel, { projectId: "p1", projectName: null, onClose: () => {} }));
    expect(html).toContain("top:3rem;width:min(34rem, 100vw)");
    expect(html).not.toMatch(/\btop-12\b|w-\[min/);
  });
});

describe("format helpers", () => {
  it("formats bytes and times", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(10 * 1024 * 1024)).toBe("10 MB");
    expect(formatBytes(-1)).toBe("");
    const now = Date.parse("2026-09-19T12:00:00Z");
    expect(formatWhen(now - 10_000, now)).toBe("just now");
    expect(formatWhen(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(formatWhen(now - 3 * 3_600_000, now)).toBe("3 h ago");
    expect(formatWhen(now - 2 * 86_400_000, now)).toBe("2 d ago");
    expect(formatWhen(now - 30 * 86_400_000, now)).toBe("2026-08-20");
  });
  it("classifies names and splits paths", () => {
    expect(imageTypeOf("a.PNG")).toBe("image/png");
    expect(imageTypeOf("a.txt")).toBeNull();
    expect(imageTypeOf(".png")).toBeNull();
    expect(isMarkdown("README.md")).toBe(true);
    expect(isMarkdown("readme")).toBe(false);
    expect(breadcrumbs("")).toEqual([]);
    expect(breadcrumbs("a/b")).toEqual([{ path: "a", name: "a" }, { path: "a/b", name: "b" }]);
    expect(parentOf("a/b")).toBe("a");
    expect(parentOf("a")).toBe("");
    expect(joinPath("", "x")).toBe("x");
    expect(joinPath("a", "x")).toBe("a/x");
  });
  it("finds a text's line ending, the one most of its lines use, and puts it back", () => {
    expect(lineEndingOf("a\r\nb\r\n")).toBe("\r\n");
    expect(lineEndingOf("a\nb\n")).toBe("\n");
    expect(lineEndingOf("no newline")).toBe("\n");
    expect(lineEndingOf("a\r\nb\r\nc\n")).toBe("\r\n");
    expect(lineEndingOf("a\r\nb\nc\n")).toBe("\n");
    expect(toEditorText("a\r\nb\n")).toBe("a\nb\n");
    expect(withLineEnding("a\nb\n", "\r\n")).toBe("a\r\nb\r\n");
    expect(withLineEnding("a\nb\n", "\n")).toBe("a\nb\n");
  });
  it("base64-encodes bytes in chunks", () => {
    const bytes = new Uint8Array(70_000).map((_, index) => index % 251);
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
  });
  it("tells the bytes of a raster image from other bytes by how they begin", () => {
    const b64 = (head: number[] | string, rest = 64) => Buffer.concat([Buffer.from(typeof head === "string" ? Buffer.from(head, "latin1") : head), Buffer.alloc(rest, 7)]).toString("base64");
    const images = {
      png: b64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      jpeg: b64([0xff, 0xd8, 0xff, 0xe0]),
      gif87: b64("GIF87a"),
      gif89: b64("GIF89a"),
      webp: b64("RIFF\x10\0\0\0WEBPVP8 "),
      bmp: b64("BM\x36\0\0\0"),
      ico: b64([0, 0, 1, 0, 1, 0]),
      avif: b64("\0\0\0\x1cftypavif"),
      tiny: b64([0x89, 0x50, 0x4e, 0x47], 0),
    };
    for (const [kind, bytes] of Object.entries(images)) expect(startsAsRasterImage(bytes), kind).toBe(true);
    const others = {
      text: b64("not a picture\n"),
      empty: "",
      riffNotWebp: b64("RIFF\x10\0\0\0WAVEfmt "),
      ftypNotImage: b64("\0\0\0\x1cftypisom"),
      pdf: b64("%PDF-1.7"),
      notBase64: "%%%%",
    };
    for (const [kind, bytes] of Object.entries(others)) expect(startsAsRasterImage(bytes), kind).toBe(false);
  });
});

describe("error helpers", () => {
  it("finds the worker's code inside a wrapped bridge rejection and strips it for display", () => {
    const rejection = { code: "WORKER_ERROR", message: "Plugin action failed: conflict: docs/plan.md changed on disk since it was opened" };
    expect(bridgeErrorMessage(rejection)).toContain("conflict");
    expect(errorCodeFrom(rejection)).toBe("conflict");
    expect(errorText(rejection)).toBe("docs/plan.md changed on disk since it was opened");
    expect(errorCodeFrom({ code: "TIMEOUT", message: "timed out" })).toBe("error");
    expect(errorText("plain")).toBe("plain");
    expect(bridgeErrorMessage(null)).toBe("error");
  });
});

type Handler = (params: Record<string, unknown>) => unknown;

/**
 * `installBridge` with actions that answer and are recorded. Each action's function is the same
 * on every render, as the host's is, so the editor's effects run as they do in the browser.
 */
function installActions(handlers: Record<string, Handler>) {
  installBridge();
  const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
  const actions = new Map<string, (params?: Record<string, unknown>) => Promise<unknown>>();
  const toast = () => null;
  const sdkUi = (globalThis as BridgeGlobal).__paperclipPluginBridge__!.sdkUi!;
  sdkUi.usePluginToast = () => toast;
  sdkUi.usePluginAction = (action: string) => {
    if (!actions.has(action)) {
      actions.set(action, async (params = {}) => {
        calls.push({ action, params });
        return (handlers[action] ?? (() => ({})))(params);
      });
    }
    return actions.get(action);
  };
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return calls;
}

const access = {
  role: "member",
  canRead: true,
  canWrite: true,
  limits: { maxEditableBytes: 1024 * 1024, maxUploadBytes: 5 * 1024 * 1024, maxDownloadBytes: 25 * 1024 * 1024 },
  workspaces: [{ id: "w1", name: "Main", path: "/srv/p1", isPrimary: true, source: "managed" }],
};
const fileEntry = (mtimeMs: number) => ({ name: "notes.txt", path: "notes.txt", kind: "file", size: 9, mtimeMs });
const readResult = (content: string, mtimeMs: number) => ({ path: "notes.txt", name: "notes.txt", size: content.length, mtimeMs, encoding: "utf8", content, binary: false, tooLarge: false });
const rejection = (text: string) => ({ code: "WORKER_ERROR", message: `Plugin action failed: ${text}` });

describe("the open file in the editor", () => {
  let container: HTMLElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  /** Opens notes.txt in the Files tab and answers its first read with `content`. */
  async function openNotes(handlers: Record<string, Handler>) {
    vi.useFakeTimers();
    const calls = installActions({
      "files.workspaces": () => access,
      "files.list": () => ({ path: "", exists: true, entries: [fileEntry(1000)] }),
      "files.write": (params) => ({ ...fileEntry(3000), size: String(params.content).length }),
      ...handlers,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(createElement(ProjectFiles, { projectId: "p1", layout: "wide" })));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { container.querySelector<HTMLButtonElement>('button[title="notes.txt"]')!.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    return calls;
  }
  const editor = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Contents of notes.txt"]')!;
  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent === label) ?? null;
  async function type(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), value);
      editor().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const poll = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(5_000); }); };
  const writes = (calls: Array<{ action: string; params: Record<string, unknown> }>) => calls.filter((call) => call.action === "files.write").map((call) => call.params);

  it("keeps what the person typed when a reload the poll started answers after the typing, and says the file changed", async () => {
    let mtime = 1000;
    let answerReload: ((value: unknown) => void) | null = null;
    const calls = await openNotes({
      "files.stat": () => fileEntry(mtime),
      "files.read": () => (mtime === 1000 ? readResult("from disk", 1000) : new Promise((resolve) => { answerReload = resolve; })),
    });
    expect(editor().value).toBe("from disk");

    mtime = 2000; // an agent writes the file
    await poll(); // the editor is clean, so the poll starts a reload...
    expect(answerReload).not.toBeNull();
    await type("my edit"); // ...and the person types before it answers
    await act(async () => { answerReload!(readResult("agent's version", 2000)); });

    expect(editor().value).toBe("my edit");
    expect(container.textContent).toContain("This file changed on disk while you were editing.");
    // The save still carries the mtime the text was loaded with, so the worker can refuse it.
    await act(async () => { button("Save")!.click(); });
    expect(writes(calls)).toEqual([expect.objectContaining({ path: "notes.txt", content: "my edit", baseMtimeMs: 1000 })]);
  });

  it("says a file deleted on disk is gone, and offers to save the text as a new file", async () => {
    let gone = false;
    const calls = await openNotes({
      "files.stat": () => { if (gone) throw rejection("not_found: no notes.txt"); return fileEntry(1000); },
      "files.read": () => readResult("from disk", 1000),
    });
    await type("still mine");
    gone = true; // an agent deletes the file
    await poll();

    expect(container.textContent).toContain("This file was deleted on disk.");
    expect(editor().value).toBe("still mine");
    await act(async () => { button("Save as new")!.click(); });
    expect(writes(calls)).toEqual([expect.objectContaining({ path: "notes.txt", content: "still mine", mustCreate: true })]);
  });

  it("opens a PNG with one read, as bytes, and an SVG as text", async () => {
    const png = { name: "logo.png", path: "logo.png", kind: "file", size: 4, mtimeMs: 1000 };
    const svg = { name: "icon.svg", path: "icon.svg", kind: "file", size: 11, mtimeMs: 1000 };
    const calls = await openNotes({
      "files.list": () => ({ path: "", exists: true, entries: [fileEntry(1000), png, svg] }),
      "files.stat": (params) => (params.path === "logo.png" ? png : svg),
      "files.read": (params) => params.path === "logo.png"
        ? (params.encoding === "base64" ? { ...png, encoding: "base64", content: "iVBORw==", binary: false, tooLarge: false } : { ...png, encoding: "none", content: null, binary: true, tooLarge: false })
        : params.path === "icon.svg" ? { ...svg, encoding: "utf8", content: "<svg></svg>", binary: false, tooLarge: false } : readResult("notes", 1000),
    });
    const reads = () => calls.filter((call) => call.action === "files.read").map((call) => `${call.params.path}:${call.params.encoding ?? "utf8"}`);
    const before = reads().length;
    await act(async () => { container.querySelector<HTMLButtonElement>('button[title="logo.png"]')!.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(reads().slice(before)).toEqual(["logo.png:base64"]);
    expect(container.querySelector<HTMLImageElement>('img[alt="logo.png"]')!.src).toBe("data:image/png;base64,iVBORw==");
    // An agent rewrites it: the poll reloads it with one read too.
    png.mtimeMs = 2000;
    await poll();
    expect(reads().slice(before)).toEqual(["logo.png:base64", "logo.png:base64"]);
    await act(async () => { container.querySelector<HTMLButtonElement>('button[title="icon.svg"]')!.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(reads().slice(before + 2)).toEqual(["icon.svg:utf8"]);
  });

  it("opens a file named as an image whose bytes are not that image as it did before the one-read change: text in the editor, other bytes as they are", async () => {
    // Bytes on disk, by name: a real JPEG, a text file named .png, an empty .gif, and a .webp that is neither text nor an image.
    const disk: Record<string, string> = { "photo.jpg": "/9j/4AAQ", "notes.png": btoa("not a picture\n"), "empty.gif": "", "odd.webp": "AAECAw==" };
    const entry = (name: string) => ({ name, path: name, kind: "file", size: atob(disk[name]!).length, mtimeMs: 1000 });
    const calls = await openNotes({
      "files.list": () => ({ path: "", exists: true, entries: [fileEntry(1000), ...Object.keys(disk).map(entry)] }),
      "files.stat": (params) => entry(String(params.path)),
      "files.read": (params) => {
        const name = String(params.path);
        if (!(name in disk)) return readResult("notes", 1000);
        if (params.encoding === "base64") return { ...entry(name), encoding: "base64", content: disk[name], binary: false, tooLarge: false };
        const text = atob(disk[name]!);
        return /[\0-\x08]/.test(text) || name === "photo.jpg"
          ? { ...entry(name), encoding: "none", content: null, binary: true, tooLarge: false }
          : { ...entry(name), encoding: "utf8", content: text, binary: false, tooLarge: false };
      },
    });
    const reads = () => calls.filter((call) => call.action === "files.read").map((call) => `${call.params.path}:${call.params.encoding ?? "utf8"}`);
    const open = async (name: string) => {
      const before = reads().length;
      await act(async () => { container.querySelector<HTMLButtonElement>(`button[title="${name}"]`)!.click(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      return reads().slice(before);
    };
    const contents = (name: string) => container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="Contents of ${name}"]`);
    const picture = (name: string) => container.querySelector<HTMLImageElement>(`img[alt="${name}"]`);

    expect(await open("photo.jpg")).toEqual(["photo.jpg:base64"]);
    expect(picture("photo.jpg")!.src).toBe("data:image/jpeg;base64,/9j/4AAQ");

    expect(await open("notes.png")).toEqual(["notes.png:base64", "notes.png:utf8"]);
    expect(contents("notes.png")!.value).toBe("not a picture\n");
    expect(picture("notes.png")).toBeNull();
    expect(button("Save")).not.toBeNull();

    expect(await open("empty.gif")).toEqual(["empty.gif:base64", "empty.gif:utf8"]);
    expect(contents("empty.gif")!.value).toBe("");
    expect(container.textContent).not.toContain("This is a binary file.");

    expect(await open("odd.webp")).toEqual(["odd.webp:base64", "odd.webp:utf8"]);
    expect(picture("odd.webp")!.src).toBe("data:image/webp;base64,AAECAw==");
    expect(contents("odd.webp")).toBeNull();
  });

  it("saves a file loaded with CRLF line endings with CRLF line endings", async () => {
    const calls = await openNotes({
      "files.stat": () => fileEntry(1000),
      "files.read": () => readResult("one\r\ntwo\r\n", 1000),
    });
    // A browser's textarea hands back its text with LF line endings, whatever it was given.
    await type("one\ntwo\nthree\n");
    await act(async () => { button("Save")!.click(); });
    expect(writes(calls)).toEqual([expect.objectContaining({ content: "one\r\ntwo\r\nthree\r\n" })]);
  });
});

// Ruling P1-R15: the host does not promise the same action function on every render. The tab's
// effects take their actions through useStableAction, so a host that hands out a new function each
// render does not re-read the access or re-list the folder on every render.
describe("action functions the host makes anew on every render", () => {
  let container: HTMLElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it("reads the access and lists the folder once, and not again on a render that changes nothing", async () => {
    vi.useFakeTimers();
    installBridge();
    const calls: string[] = [];
    let accessReads = 0;
    const handlers: Record<string, Handler> = {
      // Bounded, so a tab that re-reads on every render stops instead of looping for ever.
      "files.workspaces": () => (++accessReads > 5 ? new Promise(() => {}) : access),
      "files.list": () => ({ path: "", exists: true, entries: [fileEntry(1000)], cut: false }),
    };
    const sdkUi = (globalThis as BridgeGlobal).__paperclipPluginBridge__!.sdkUi!;
    sdkUi.usePluginAction = (action: string) => async (params: Record<string, unknown> = {}) => {
      calls.push(action);
      return (handlers[action] ?? (() => ({})))(params);
    };
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(createElement(ProjectFiles, { projectId: "p1", layout: "wide" })));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => root.render(createElement(ProjectFiles, { projectId: "p1", layout: "wide" })));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(container.querySelector('button[title="notes.txt"]')).not.toBeNull();
    expect(calls.filter((action) => action === "files.workspaces")).toHaveLength(1);
    expect(calls.filter((action) => action === "files.list")).toHaveLength(1);
  });
});

describe("the folder list", () => {
  let container: HTMLElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const entries = (count: number) => Array.from({ length: count }, (_, index) => ({ name: `f${String(index).padStart(5, "0")}.txt`, path: `f${String(index).padStart(5, "0")}.txt`, kind: "file", size: 1, mtimeMs: 1000 }));

  /** Mounts the Files tab with `handlers`, counting every commit React makes under it. */
  async function mount(handlers: Record<string, Handler>) {
    vi.useFakeTimers();
    const calls = installActions({ "files.workspaces": () => access, ...handlers });
    const commits = { count: 0 };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(createElement(Profiler, { id: "files", onRender: () => { commits.count += 1; } }, createElement(ProjectFiles, { projectId: "p1", layout: "wide" }))));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    return { calls, commits };
  }
  /** `seconds` passing one at a time, so React renders between timers as a browser would. */
  async function wait(seconds: number) {
    for (let second = 0; second < seconds; second += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  }
  const rows = () => container.querySelectorAll('ul[aria-label="Files"] > li').length;
  const listCalls = (calls: Array<{ action: string }>) => calls.filter((call) => call.action === "files.list").length;

  it("shows all of a folder of 2,000 entries, and says so when the worker cut a larger one at 2,000", async () => {
    await mount({ "files.list": () => ({ path: "", exists: true, entries: entries(2_000), cut: false }) });
    expect(rows()).toBe(2_000);
    expect(container.textContent).not.toContain("only the first");
    act(() => root.unmount());
    container.remove();
    await mount({ "files.list": () => ({ path: "", exists: true, entries: entries(2_000), cut: true }) });
    expect(rows()).toBe(2_000);
    expect(container.textContent).toContain("This folder has more than 2,000 entries; only the first 2,000 are listed here. Use the Terminal or ask an agent to work with the rest.");
    // Drawing 2,000 rows twice in jsdom takes about 1.5 s alone on a fast workstation, but 6 s on two of its cores
    // while the other packages' tests run, and over 5 s on a GitHub runner: past vitest's default 5 s, after which
    // the timed-out run left its listing mounted and failed the tests after it.
  }, 30_000);

  it("redraws nothing when a poll finds the folder unchanged, and shows a change at the next poll", async () => {
    let listing = { path: "", exists: true, entries: entries(3), cut: false };
    // A new object for every answer, as the bridge's JSON gives.
    const { calls, commits } = await mount({ "files.list": () => structuredClone(listing) });
    const before = commits.count;
    await wait(15);
    expect(listCalls(calls)).toBe(4);
    expect(commits.count).toBe(before);
    listing = { ...listing, entries: [...entries(3), { name: "new.txt", path: "new.txt", kind: "file", size: 2, mtimeMs: 3000 }] };
    await wait(5);
    expect(commits.count).toBeGreaterThan(before);
    expect(container.querySelector('button[title="new.txt"]')).not.toBeNull();
  });

  it("waits longer between listings while they keep failing, and every 5 s again after one succeeds", async () => {
    let fail = true;
    const { calls } = await mount({
      "files.list": () => {
        if (fail) throw rejection("forbidden: this project's folder is a system folder of the server");
        return { path: "", exists: true, entries: entries(1), cut: false };
      },
    });
    // Two minutes of failures: listings at 0, 5, 15, 35 and 75 s, not every 5 s.
    await wait(120);
    expect(listCalls(calls)).toBe(5);
    expect(container.textContent).toContain("this project's folder is a system folder of the server");
    fail = false;
    await wait(15); // the next listing, a minute after the fifth failure
    expect(listCalls(calls)).toBe(6);
    expect(rows()).toBe(1);
    await wait(10);
    expect(listCalls(calls)).toBe(8);
  });

  it("lists nothing while the page is hidden and lists again once it is shown", async () => {
    const { calls } = await mount({ "files.list": () => ({ path: "", exists: true, entries: entries(1), cut: false }) });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await wait(60);
    expect(listCalls(calls)).toBe(1);
    visibility.mockReturnValue("visible");
    await wait(5);
    expect(listCalls(calls)).toBe(2);
  });

  it("lists once, at once, when the page is shown again after it skipped a listing, also while waiting out failures", async () => {
    const { calls } = await mount({ "files.list": () => { throw rejection("unavailable: the worker is restarting"); } });
    await wait(80); // listings at 0, 5, 15, 35 and 75 s; the next is due at 135 s
    expect(listCalls(calls)).toBe(5);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const show = async () => {
      visibility.mockReturnValue("visible");
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    };
    // Hidden and shown before a listing came due: nothing was skipped, so nothing is listed early.
    await wait(10);
    await show();
    expect(listCalls(calls)).toBe(5);
    visibility.mockReturnValue("hidden");
    await wait(50); // to 140 s: the listing due at 135 s is skipped
    expect(listCalls(calls)).toBe(5);
    await show();
    expect(listCalls(calls)).toBe(6);
    // Not again a moment later: the next one waits out the failures, counted from this listing.
    await wait(59);
    expect(listCalls(calls)).toBe(6);
    await wait(1);
    expect(listCalls(calls)).toBe(7);
    visibility.mockRestore();
  });

  it("lists a folder opened while listings were failing at once, and waits after its own failures as for a first one", async () => {
    let failing = false;
    const { calls } = await mount({
      "files.list": (params) => {
        if (params.path === "" && !failing) return { path: "", exists: true, entries: [{ name: "sub", path: "sub", kind: "dir", size: 0, mtimeMs: 1000 }], cut: false };
        throw rejection("unavailable: the worker is restarting");
      },
    });
    failing = true;
    await wait(41); // the root fails at 5, 10, 20 and 40 s: four in a row
    const sub = () => calls.filter((call) => call.action === "files.list" && call.params.path === "sub").length;
    await act(async () => { container.querySelector<HTMLButtonElement>('button[title="sub"]')!.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(sub()).toBe(1);
    await wait(5);
    expect(sub()).toBe(2);
  });

  it("asks the disk whether an uploaded name is taken when the list was cut, and offers to replace it", async () => {
    const { calls } = await mount({
      "files.list": () => ({ path: "", exists: true, entries: entries(2_000), cut: true }),
      "files.stat": (params) => {
        if (params.path === "zz-last.txt") return { name: "zz-last.txt", path: "zz-last.txt", kind: "file", size: 1, mtimeMs: 1000 };
        throw rejection("not_found: no zz-new.txt");
      },
      "files.upload": () => ({ path: "x", size: 1 }),
    });
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Upload files"]')!;
    for (const name of ["zz-last.txt", "zz-new.txt"]) {
      Object.defineProperty(input, "files", { configurable: true, value: [new File(["x"], name)] });
      await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    }
    vi.unstubAllGlobals();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith("zz-last.txt already exists. Replace it?");
    expect(calls.filter((call) => call.action === "files.upload").map((call) => [call.params.name, call.params.overwrite])).toEqual([["zz-last.txt", true], ["zz-new.txt", false]]);
  });
});
