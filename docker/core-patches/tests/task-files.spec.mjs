import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { applyToText } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Two byte-exact slices of core 2026.1117.0's main UI bundle, ui/dist/assets/index-Pg4ABd_i.js
// (3,681,854 bytes, sha256 7ce1f78b49a2b3c7052c9e331bc00f57de632daedf76f44ce7c0eb837ddfe4f6),
// nothing edited inside either. Each is regenerated with
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/ui/dist/assets/index-Pg4ABd_i.js bs=1 skip=<offset> count=<length> status=none' > tests/fixtures/<name>
// The test below checks each file's sha256, so a hand edit is noticed. The slices cannot show that
// the pattern matches the whole bundle once: `expect` does at image build, and so does the probe.
const SLICES = {
  // From the upload helper `addStagedFilesToIssue` to the end of the dialog's create mutation, which calls it.
  dialog: { name: "new-task-dialog-2026.1117.0.js", offset: 2688258, length: 7939, sha256: "366bbef8bd60ad56cee796593267bd0f5e6113d36f6ebc53818cb2ddb50131de" },
  // The issues API client from `addComment` to `uploadAttachment`, the two methods the helper's message uses.
  client: { name: "issues-api-2026.1117.0.js", offset: 943271, length: 1684, sha256: "782cedc7c0bf397ab62185a5764207544617f33db660b60c8075aa6a046dad4a" },
};
const fixtureText = async ({ name }) => readFile(path.join(HERE, "fixtures", name), "utf8");
const DIALOG_2026_1117_0 = await fixtureText(SLICES.dialog);
const CLIENT_2026_1117_0 = await fixtureText(SLICES.client);

const filesPatch = PATCHES.find((entry) => entry.id === "new-task-files-message");

/** Runs `source` (an expression) with `scope`'s names in reach, the bundle's other names stubbed by it. */
function inScope(source, scope) {
  return new Function("scope", `with (scope) { return (${source}); }`)(new Proxy(scope, { has: (target, key) => key in target }));
}

/** Like inScope, but every other name the code reads that is not a JavaScript global is an identity function. */
function withStubs(source, named) {
  const scope = new Proxy(named, {
    has: (target, key) => key in target || (typeof key === "string" && !(key in globalThis)),
    get: (target, key) => (key in target ? target[key] : (value) => value),
  });
  return new Function("scope", `with (scope) { return (${source}); }`)(scope);
}

/** The upload helper, cut from the bundle by the name esbuild's keepNames gives it. */
function helperSource(bundle) {
  const [naming, id] = bundle.match(/[\w$]+\(([\w$]+),"addStagedFilesToIssue"\)/);
  const start = bundle.indexOf(`async function ${id}(`);
  const end = bundle.indexOf(`}${naming}`, start) + 1;
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return bundle.slice(start, end);
}

/**
 * The helper as the dialog runs it, on a fake issues API. Its upload receipts (kept in localStorage
 * by the core, so a retried create skips files already uploaded) live in `receipts`.
 */
function helperFrom(bundle, api, receipts = new Map(), FileReader = undefined) {
  const source = helperSource(bundle);
  const [, client] = source.match(/await ([\w$]+)\.uploadAttachment\(/);
  const [, load] = source.match(/=[\w$]+\?([\w$]+)\([\w$]+\):new Set/);
  const [, save] = source.match(/\.add\([\w$]+\),([\w$]+)\(/);
  const [, identity] = source.match(/JSON\.stringify\(\[([\w$]+)\(/);
  return inScope(source, {
    [client]: api,
    [load]: (key) => new Set(receipts.get(key) ?? []),
    [save]: (key, set) => receipts.set(key, [...set]),
    [identity]: (staged) => [staged.kind, staged.documentKey ?? "", staged.file.name].join(":"),
    ...(FileReader ? { FileReader } : {}),
  });
}

function fakeIssuesApi({ failUpload = [], failComment = false } = {}) {
  let next = 0;
  return {
    upsertDocument: vi.fn(async () => ({})),
    uploadAttachment: vi.fn(async (_companyId, _issueId, file) => {
      if (failUpload.includes(file.name)) throw new Error("upload failed");
      next += 1;
      return { id: `att-${next}`, contentPath: `/api/attachments/att-${next}/content`, originalFilename: file.name };
    }),
    addComment: vi.fn(async () => {
      if (failComment) throw new Error("comment failed");
      return { id: "comment-1" };
    }),
  };
}

/** What the browser's FileReader does for the helper's upload receipts. */
class FakeFileReader {
  readAsArrayBuffer(file) {
    file.text().then((text) => {
      this.result = new TextEncoder().encode(text).buffer;
      this.onload();
    });
  }
}

const file = (name, text = "x") => ({ name, size: text.length, lastModified: 1, text: async () => text });
const staged = [
  { kind: "document", documentKey: "notes", title: "Notes", file: file("notes.md", "# Notes") },
  { kind: "attachment", file: file("brief.pdf") },
  { kind: "attachment", file: file("a[1].png") },
];
const input = (stagedFiles, extra = {}) => ({ companyId: "co-1", issueId: "issue-1", stagedFiles, ...extra });

describe("new-task-files-message", () => {
  it("runs on the slices of the 2026.1117.0 bundle recorded above, unedited", async () => {
    for (const slice of Object.values(SLICES)) {
      const bytes = await readFile(path.join(HERE, "fixtures", slice.name));
      expect(bytes.length, slice.name).toBe(slice.length);
      expect(createHash("sha256").update(bytes).digest("hex"), slice.name).toBe(slice.sha256);
    }
  });

  it("the dialog's create mutation hands its staged files, the new task's id and its owner check to the helper", () => {
    const [, id] = DIALOG_2026_1117_0.match(/[\w$]+\(([\w$]+),"addStagedFilesToIssue"\)/);
    const call = DIALOG_2026_1117_0.match(new RegExp(`mutationFn:[\\w$]+\\(async\\([^)]*\\)=>\\{[^]*?const ([\\w$]+)=await ([\\w$]+)\\.create\\([^)]*\\);[^;]*;const [\\w$]+=await ${id.replace(/\$/g, "\\$")}\\(\\{companyId:[\\w$]+,issueId:\\1\\.id,stagedFiles:[\\w$]+,assertCurrentOwner:[\\w$]+,idempotencyKey:`));
    expect(call).not.toBeNull();
    expect(DIALOG_2026_1117_0.split(`await ${id}(`)).toHaveLength(2);
  });

  it("is a standing KyoubeAI patch: no upstream to wait for, so no upstream link and no upstreamFix", () => {
    expect(filesPatch).toBeDefined();
    expect(filesPatch.standing).toBe("KyoubeAI task files: files added in the New task dialog are the task's first message");
    expect(filesPatch.upstream).toBeUndefined();
    expect(filesPatch.upstreamFix).toBeUndefined();
    expect(filesPatch.expect).toBe(1);
    expect(filesPatch.files).toEqual(["ui/dist/assets/*.js"]);
    expect(filesPatch.pattern.flags).toContain("g");
  });

  it("matches the 2026.1117.0 dialog slice exactly once, in the upload helper, whatever the minifier called the identifiers, and not again once applied", () => {
    const once = applyToText(DIALOG_2026_1117_0, filesPatch);
    expect(once.count).toBe(1);
    expect(applyToText(once.text, filesPatch).count).toBe(0);
    expect(helperSource(once.text)).toContain("/* kyoube-task-files */");
    const renamed = helperSource(DIALOG_2026_1117_0)
      .replace(/(?<![\w$."])(e|t|n|r|a|l)(?![\w$"])/g, (name) => `${name}$q`)
      .replaceAll("jn.", "Q1.");
    expect(renamed).not.toBe(helperSource(DIALOG_2026_1117_0));
    expect(applyToText(renamed, filesPatch).count).toBe(1);
  });

  it("leaves a helper that still parses", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "core-patches-task-files-"));
    try {
      const target = path.join(dir, "helper.mjs");
      await writeFile(target, helperSource(applyToText(DIALOG_2026_1117_0, filesPatch).text));
      await expect(promisify(execFile)(process.execPath, ["--check", target])).resolves.toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("calls the bundle's own issues client as it is in 2026.1117.0: addComment(issueId, body, reopen, interrupt, attachmentIds) binds the files, and an upload resolves to the server's attachment as is", async () => {
    // The issues API client's two methods, verbatim; their response normaliser is stubbed as identity.
    const comment = CLIENT_2026_1117_0.match(/addComment:[\w$]+\((\([^()]*\)=>[\w$]+\(([\w$]+)\.post\(`\/issues\/\$\{[\w$]+\}\/comments`[^]*?),"addComment"\)/);
    expect(comment).not.toBeNull();
    const addComment = withStubs(comment[1], { [comment[2]]: { post: (url, body) => ({ url, body }) } });
    expect(addComment.length).toBe(6);
    expect(addComment("issue-1", "[brief.pdf](/api/attachments/att-1/content)", undefined, undefined, ["att-1"])).toEqual({
      url: "/issues/issue-1/comments",
      body: { body: "[brief.pdf](/api/attachments/att-1/content)", attachmentIds: ["att-1"] },
    });
    const upload = CLIENT_2026_1117_0.match(/uploadAttachment:[\w$]+\((\([^()]*\)=>\{[^{}]*?([\w$]+)\.postForm\(`\/companies\/\$\{[\w$]+\}\/issues\/\$\{[\w$]+\}\/attachments`,[\w$]+\)\}),"uploadAttachment"\)/);
    expect(upload).not.toBeNull();
    const stored = { id: "att-1", contentPath: "/api/attachments/att-1/content" };
    const postForm = vi.fn(async () => stored);
    const uploadAttachment = withStubs(upload[1], { [upload[2]]: { postForm } });
    expect(await uploadAttachment("co-1", "issue-1", new File(["x"], "brief.pdf"))).toBe(stored);
    expect(postForm.mock.calls[0][0]).toBe("/companies/co-1/issues/issue-1/attachments");
    expect(postForm.mock.calls[0][1].get("file").name).toBe("brief.pdf");
    expect(postForm.mock.calls[0][1].has("issueCommentId")).toBe(false);
  });

  it("without the patch, the uploaded files are bound to no message (what the patch changes)", async () => {
    const api = fakeIssuesApi();
    const failures = await helperFrom(DIALOG_2026_1117_0, api)(input(staged));
    expect(api.uploadAttachment).toHaveBeenCalledTimes(2);
    expect(api.addComment).not.toHaveBeenCalled();
    expect(failures).toEqual([]);
  });

  it("posts the uploaded files as the task's first message, bound to them, after every upload, and leaves documents to the core", async () => {
    const api = fakeIssuesApi();
    const failures = await helperFrom(applyToText(DIALOG_2026_1117_0, filesPatch).text, api)(input(staged));
    expect(api.upsertDocument).toHaveBeenCalledTimes(1);
    expect(api.upsertDocument.mock.calls[0].slice(0, 2)).toEqual(["issue-1", "notes"]);
    expect(api.uploadAttachment.mock.calls.map((call) => call[2].name)).toEqual(["brief.pdf", "a[1].png"]);
    expect(api.addComment).toHaveBeenCalledTimes(1);
    expect(api.addComment).toHaveBeenCalledWith(
      "issue-1",
      "[brief.pdf](/api/attachments/att-1/content)\n[a\\[1\\].png](/api/attachments/att-2/content)",
      undefined,
      undefined,
      ["att-1", "att-2"],
    );
    expect(api.addComment.mock.invocationCallOrder[0]).toBeGreaterThan(Math.max(...api.uploadAttachment.mock.invocationCallOrder));
    expect(failures).toEqual([]);
  });

  it("posts nothing for a task created with no files, or with documents only", async () => {
    for (const stagedFiles of [[], staged.slice(0, 1)]) {
      const api = fakeIssuesApi();
      expect(await helperFrom(applyToText(DIALOG_2026_1117_0, filesPatch).text, api)(input(stagedFiles))).toEqual([]);
      expect(api.addComment).not.toHaveBeenCalled();
    }
  });

  it("leaves a failed upload out of the message and still reports it", async () => {
    const api = fakeIssuesApi({ failUpload: ["brief.pdf"] });
    const failures = await helperFrom(applyToText(DIALOG_2026_1117_0, filesPatch).text, api)(input(staged));
    expect(api.addComment).toHaveBeenCalledWith("issue-1", "[a\\[1\\].png](/api/attachments/att-1/content)", undefined, undefined, ["att-1"]);
    expect(failures).toEqual(["brief.pdf"]);
  });

  it("reports the files as failures when the message cannot be sent, and still returns", async () => {
    const api = fakeIssuesApi({ failComment: true });
    expect(await helperFrom(applyToText(DIALOG_2026_1117_0, filesPatch).text, api)(input(staged))).toEqual(["brief.pdf", "a[1].png"]);
  });

  it("checks the dialog's owner before the message, as the core does before every write: a changed owner sends nothing", async () => {
    // How many owner checks the core's own helper makes for these files.
    let checks = 0;
    await helperFrom(DIALOG_2026_1117_0, fakeIssuesApi())(input(staged, { assertCurrentOwner: () => { checks += 1; } }));
    const api = fakeIssuesApi();
    let calls = 0;
    const assertCurrentOwner = () => {
      calls += 1;
      if (calls > checks) throw new Error("owner changed");
    };
    await expect(helperFrom(applyToText(DIALOG_2026_1117_0, filesPatch).text, api)(input(staged, { assertCurrentOwner }))).rejects.toThrow("owner changed");
    expect(api.uploadAttachment).toHaveBeenCalledTimes(2);
    expect(api.addComment).not.toHaveBeenCalled();
  });

  it("does not post the message twice when the create is retried with the same idempotency key", async () => {
    const receipts = new Map();
    const patched = applyToText(DIALOG_2026_1117_0, filesPatch).text;
    const first = fakeIssuesApi();
    await helperFrom(patched, first, receipts, FakeFileReader)(input(staged, { idempotencyKey: "create-1" }));
    expect(first.addComment).toHaveBeenCalledTimes(1);
    expect(receipts.get("create-1")).toHaveLength(3);
    const retry = fakeIssuesApi();
    expect(await helperFrom(patched, retry, receipts, FakeFileReader)(input(staged, { idempotencyKey: "create-1" }))).toEqual([]);
    expect(retry.uploadAttachment).not.toHaveBeenCalled();
    expect(retry.addComment).not.toHaveBeenCalled();
  });
});
