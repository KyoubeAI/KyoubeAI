// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectFiles } from "../src/ui/ProjectFiles.js";
import { ProjectFilesTab } from "../src/ui/ProjectFilesTab.js";
import { GlobalFilesButton, issueRefFromPath, TaskFilesPanel } from "../src/ui/GlobalFilesButton.js";
import { filesTabPath, ProjectSidebarItem } from "../src/ui/ProjectSidebarItem.js";
import { breadcrumbs, bytesToBase64, formatBytes, formatWhen, imageTypeOf, isMarkdown, joinPath, lineEndingOf, parentOf, toEditorText, withLineEnding } from "../src/ui/format.js";
import { bridgeErrorMessage, errorCodeFrom, errorText } from "../src/ui/error-code.js";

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
