import { mkdirSync, promises as fsp, readdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FilesError } from "../src/errors.js";
import { mapFsError } from "../src/fs-errors.js";
import { WorkspaceFiles } from "../src/fs-service.js";

let base: string;
let root: string;
let outside: string;
let files: WorkspaceFiles;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "kyoube-files-"));
  root = path.join(base, "project", "_default");
  outside = path.join(base, "outside");
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "secret.txt"), "top secret");
  files = new WorkspaceFiles(root, { maxReadBytes: 1024 * 1024, maxWriteBytes: 64 * 1024 });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(base, { recursive: true, force: true });
});

/**
 * Runs `hook` once, the first time the service opens, reads, writes or renames a path inside
 * `dir`: the moment after its checks and before its I/O, which is where an agent's change lands
 * when it races a person's save.
 */
function beforeFirstIo(dir: string, hook: () => void): void {
  let fired = false;
  for (const name of ["open", "readFile", "writeFile", "rename"] as const) {
    const original = fsp[name] as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fsp, name).mockImplementation(((...args: unknown[]) => {
      if (!fired && typeof args[0] === "string" && args[0].startsWith(dir + path.sep)) {
        fired = true;
        hook();
      }
      return original.apply(fsp, args);
    }) as never);
  }
}

describe("WorkspaceFiles listing and reading", () => {
  it("lists folders first, then files, case-insensitively, with kinds and sizes", async () => {
    await writeFile(path.join(root, "b.txt"), "bb");
    await writeFile(path.join(root, "A.txt"), "a");
    await mkdir(path.join(root, "src"));
    await symlink(path.join(outside, "secret.txt"), path.join(root, "link"));
    const listing = await files.list("");
    expect(listing.exists).toBe(true);
    expect(listing.entries.map((entry) => [entry.name, entry.kind, entry.size])).toEqual([
      ["src", "dir", 0],
      ["A.txt", "file", 1],
      ["b.txt", "file", 2],
      ["link", "symlink", 0],
    ]);
    expect(listing.entries.map((entry) => entry.path)).toEqual(["src", "A.txt", "b.txt", "link"]);
  });

  it("reports a folder that does not exist yet instead of failing", async () => {
    const missing = new WorkspaceFiles(path.join(base, "never"), { maxReadBytes: 1024, maxWriteBytes: 1024 });
    expect(await missing.list("")).toEqual({ path: "", exists: false, entries: [], cut: false });
    await expect(missing.read("a.txt")).rejects.toThrow("not_found");
  });

  it("reads text as utf8, flags binary, and refuses to truncate a large file", async () => {
    await writeFile(path.join(root, "notes.md"), "# hi\n");
    await writeFile(path.join(root, "img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    const text = await files.read("notes.md");
    expect(text).toMatchObject({ name: "notes.md", encoding: "utf8", content: "# hi\n", binary: false, tooLarge: false, size: 5 });
    const binary = await files.read("img.png");
    expect(binary).toMatchObject({ encoding: "none", content: null, binary: true });
    const raw = await files.read("img.png", { encoding: "base64" });
    expect(raw).toMatchObject({ encoding: "base64", content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]).toString("base64") });
    const large = await files.read("notes.md", { maxBytes: 2 });
    expect(large).toMatchObject({ encoding: "none", content: null, tooLarge: true, size: 5 });
  });

  it("refuses to read a folder, a symlink, or the root", async () => {
    await mkdir(path.join(root, "dir"));
    await symlink(path.join(outside, "secret.txt"), path.join(root, "link"));
    await expect(files.read("dir")).rejects.toThrow("invalid");
    await expect(files.read("link")).rejects.toThrow("symbolic link");
    await expect(files.read("")).rejects.toThrow("invalid");
    await expect(files.read("nope")).rejects.toThrow("not_found");
  });

  it("never follows a symlinked folder out of the root", async () => {
    await symlink(outside, path.join(root, "escape"));
    await expect(files.list("escape")).rejects.toThrow("symbolic link");
    await expect(files.read("escape/secret.txt")).rejects.toThrow("outside the project folder");
    await expect(files.write("escape/new.txt", "x")).rejects.toThrow("outside the project folder");
    await expect(files.mkdir("escape/dir")).rejects.toThrow("outside the project folder");
    expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("top secret");
  });

  it("refuses paths that try to leave the root before touching the disk", async () => {
    await expect(files.list("../outside")).rejects.toThrow("invalid");
    await expect(files.read("/etc/passwd")).rejects.toThrow("invalid");
    await expect(files.write("../outside/x.txt", "x")).rejects.toThrow("invalid");
  });
});

describe("WorkspaceFiles writing", () => {
  it("creates, saves, and enforces the size limit", async () => {
    const created = await files.write("a/../new.txt", "hello");
    expect(created).toMatchObject({ path: "new.txt", kind: "file", size: 5 });
    expect(await readFile(path.join(root, "new.txt"), "utf8")).toBe("hello");
    await expect(files.write("big.txt", "x".repeat(64 * 1024 + 1))).rejects.toThrow("limit");
    await expect(files.write("", "x")).rejects.toThrow("invalid");
  });

  it("creates the project folder itself on the first write", async () => {
    const fresh = new WorkspaceFiles(path.join(base, "later", "_default"), { maxReadBytes: 1024, maxWriteBytes: 1024 });
    await fresh.mkdir("docs");
    expect((await fresh.list("")).entries.map((entry) => entry.name)).toEqual(["docs"]);
  });

  it("detects a concurrent change through the base mtime", async () => {
    await files.write("shared.txt", "v1");
    const seen = await files.read("shared.txt");
    // An agent writes to the same file; force a visibly different mtime.
    await writeFile(path.join(root, "shared.txt"), "agent");
    const { utimes } = await import("node:fs/promises");
    await utimes(path.join(root, "shared.txt"), new Date(seen.mtimeMs + 5_000), new Date(seen.mtimeMs + 5_000));
    await expect(files.write("shared.txt", "mine", { baseMtimeMs: seen.mtimeMs })).rejects.toThrow("conflict");
    expect(await readFile(path.join(root, "shared.txt"), "utf8")).toBe("agent");
    // Without a base mtime (an explicit overwrite) the save goes through.
    await files.write("shared.txt", "mine");
    expect(await readFile(path.join(root, "shared.txt"), "utf8")).toBe("mine");
  });

  it("honours mustCreate and mustExist", async () => {
    await files.write("x.txt", "1");
    await expect(files.write("x.txt", "2", { mustCreate: true })).rejects.toThrow("exists");
    await expect(files.write("y.txt", "2", { mustExist: true })).rejects.toThrow("not_found");
  });

  it("does not write through a symlink or onto a folder", async () => {
    await symlink(path.join(outside, "secret.txt"), path.join(root, "link"));
    await mkdir(path.join(root, "dir"));
    await expect(files.write("link", "pwned")).rejects.toThrow("symbolic link");
    await expect(files.write("dir", "x")).rejects.toThrow("invalid");
    expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("top secret");
  });

  it("writes base64 content and rejects malformed base64", async () => {
    await files.write("bin", Buffer.from([1, 2, 3]).toString("base64"), { encoding: "base64" });
    expect([...(await readFile(path.join(root, "bin")))]).toEqual([1, 2, 3]);
    await expect(files.write("bin2", "not base64!", { encoding: "base64" })).rejects.toThrow("invalid");
  });

  it("makes folders, renames, and deletes with the folder guard", async () => {
    await files.mkdir("docs");
    await expect(files.mkdir("docs")).rejects.toThrow("exists");
    await expect(files.mkdir("missing/child")).rejects.toThrow("not_found");
    await files.write("docs/a.txt", "a");
    const renamed = await files.rename("docs/a.txt", "docs/b.txt");
    expect(renamed).toMatchObject({ path: "docs/b.txt", kind: "file" });
    await files.write("c.txt", "c");
    await expect(files.rename("c.txt", "docs/b.txt")).rejects.toThrow("exists");
    await expect(files.rename("docs", "docs/inner")).rejects.toThrow("into itself");
    await expect(files.rename("docs", "docs")).rejects.toThrow("invalid");
    await expect(files.remove("docs")).rejects.toThrow("confirm deleting");
    expect(await files.remove("docs", { recursive: true })).toEqual({ path: "docs", kind: "dir" });
    expect(await files.remove("c.txt")).toEqual({ path: "c.txt", kind: "file" });
    await expect(files.remove("")).rejects.toThrow("invalid");
    expect((await files.list("")).entries).toEqual([]);
  });

  it("deletes a symlink itself, never its target", async () => {
    await symlink(path.join(outside, "secret.txt"), path.join(root, "link"));
    await symlink(outside, path.join(root, "dirlink"));
    expect(await files.remove("link")).toEqual({ path: "link", kind: "symlink" });
    expect(await files.remove("dirlink", { recursive: true })).toEqual({ path: "dirlink", kind: "symlink" });
    expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("top secret");
  });
});

async function codeOf(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    return { code: (error as { code: string }).code, message: (error as Error).message };
  }
  throw new Error("expected a rejection");
}

describe("WorkspaceFiles readLines", () => {
  it("pages a file", async () => {
    await writeFile(path.join(root, "a.txt"), "a\nb\nc\n");
    expect(await files.readLines("a.txt", { offset: 2, limit: 1, maxBytes: 1000 })).toMatchObject({
      kind: "text",
      content: "b\n",
      startLine: 2,
      endLine: 2,
      totalLines: 3,
    });
  });

  it("keeps CRLF and a missing final newline", async () => {
    await writeFile(path.join(root, "c.txt"), "x\r\ny");
    const first = await files.readLines("c.txt", { limit: 1, maxBytes: 1000 });
    const second = await files.readLines("c.txt", { offset: 2, maxBytes: 1000 });
    expect(first).toMatchObject({ totalLines: 2, content: "x\r\n" });
    expect(second).toMatchObject({ content: "y", startLine: 2, endLine: 2 });
  });

  it("handles multi-byte text", async () => {
    await writeFile(path.join(root, "m.txt"), "é😀\n漢字\n");
    expect(await files.readLines("m.txt", { offset: 2, maxBytes: 1000 })).toMatchObject({ totalLines: 2, content: "漢字\n" });
  });

  it("handles an empty file and an offset past the end", async () => {
    await writeFile(path.join(root, "e.txt"), "");
    expect(await files.readLines("e.txt", { maxBytes: 1000 })).toMatchObject({ totalLines: 0, content: "", startLine: 1, endLine: 0 });
    await writeFile(path.join(root, "a.txt"), "a\nb\nc\n");
    expect(await files.readLines("a.txt", { offset: 9, maxBytes: 1000 })).toMatchObject({ content: "", startLine: 9, endLine: 8, totalLines: 3 });
  });

  it("refuses bad paging, flags binary and too large", async () => {
    await writeFile(path.join(root, "a.txt"), "a\nb\nc\n");
    expect((await codeOf(files.readLines("a.txt", { offset: 0, maxBytes: 1000 }))).code).toBe("invalid");
    expect((await codeOf(files.readLines("a.txt", { limit: 2001, maxBytes: 1000 }))).code).toBe("invalid");
    await writeFile(path.join(root, "img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    expect(await files.readLines("img.png", { maxBytes: 1000 })).toMatchObject({ kind: "binary" });
    expect(await files.readLines("a.txt", { maxBytes: 3 })).toMatchObject({ kind: "too_large", size: 6 });
  });
});

describe("WorkspaceFiles edit", () => {
  it("replaces one exact passage", async () => {
    await writeFile(path.join(root, "f.txt"), "one\r\ntwo\r\nthree");
    const result = await files.edit("f.txt", { oldText: "two", newText: "2", maxBytes: 1000 });
    expect(result.replacements).toBe(1);
    expect(await readFile(path.join(root, "f.txt"), "utf8")).toBe("one\r\n2\r\nthree");
  });

  it("counts matches", async () => {
    await writeFile(path.join(root, "f.txt"), "a a");
    const failure = await codeOf(files.edit("f.txt", { oldText: "a", newText: "b", maxBytes: 1000 }));
    expect(failure.code).toBe("invalid");
    expect(failure.message).toContain("the passage matches 2 times: add surrounding text or set replaceAll");
    const result = await files.edit("f.txt", { oldText: "a", newText: "b", replaceAll: true, maxBytes: 1000 });
    expect(result.replacements).toBe(2);
    expect(await readFile(path.join(root, "f.txt"), "utf8")).toBe("b b");
  });

  it("refuses what it cannot do exactly", async () => {
    await writeFile(path.join(root, "f.txt"), "hello");
    expect((await codeOf(files.edit("f.txt", { oldText: "", newText: "x", maxBytes: 1000 }))).code).toBe("invalid");
    const missing = await codeOf(files.edit("f.txt", { oldText: "zzz", newText: "x", maxBytes: 1000 }));
    expect(missing.code).toBe("invalid");
    expect(missing.message).toContain("the passage was not found");
    await writeFile(path.join(root, "img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    expect((await codeOf(files.edit("img.png", { oldText: "a", newText: "b", maxBytes: 1000 }))).code).toBe("invalid");
    const seen = (await stat(path.join(root, "f.txt"))).mtimeMs;
    expect((await codeOf(files.edit("f.txt", { oldText: "hello", newText: "x", baseMtimeMs: seen - 1000, maxBytes: 1000 }))).code).toBe("conflict");
    expect((await codeOf(files.edit("f.txt", { oldText: "hello", newText: "x".repeat(50), maxBytes: 20 }))).code).toBe("limit");
    expect(await readFile(path.join(root, "f.txt"), "utf8")).toBe("hello");
  });

  it("refuses a file larger than maxBytes", async () => {
    await writeFile(path.join(root, "big.txt"), "x".repeat(50));
    expect((await codeOf(files.edit("big.txt", { oldText: "x", newText: "y", replaceAll: true, maxBytes: 20 }))).code).toBe("limit");
  });
});

describe("WorkspaceFiles write mtime and parents", () => {
  it("accepts a millisecond-rounded baseMtimeMs", async () => {
    const target = path.join(root, "t.txt");
    await writeFile(target, "v1");
    await utimes(target, new Date(1_700_000_000_123.456), new Date(1_700_000_000_123.456));
    const mtime = (await stat(target)).mtimeMs;
    await files.write("t.txt", "v2", { baseMtimeMs: Math.floor(mtime) });
    await utimes(target, new Date(1_700_000_000_123.456), new Date(1_700_000_000_123.456));
    const again = (await stat(target)).mtimeMs;
    expect((await codeOf(files.write("t.txt", "v3", { baseMtimeMs: Math.floor(again) - 1 }))).code).toBe("conflict");
  });

  it("does not create a missing parent folder", async () => {
    expect((await codeOf(files.write("nope/x.txt", "x"))).code).toBe("not_found");
    await expect(stat(path.join(root, "nope"))).rejects.toThrow();
  });
});

describe("WorkspaceFiles deep listing", () => {
  it("descends to the depth, breadth first, and refuses a bad depth", async () => {
    await mkdir(path.join(root, "a", "b", "c"), { recursive: true });
    await writeFile(path.join(root, "a", "b", "c", "d.txt"), "d");
    const listing = await files.list("", { depth: 3 });
    expect(listing.entries.map((entry) => entry.path)).toEqual(["a", "a/b", "a/b/c"]);
    expect(listing.cut).toBe(false);
    expect((await codeOf(files.list("", { depth: 4 }))).code).toBe("invalid");
    expect((await codeOf(files.list("", { depth: 0 }))).code).toBe("invalid");
  });

  it("lists a symlink and does not follow it", async () => {
    await mkdir(path.join(root, "a"));
    await symlink("..", path.join(root, "a", "loop"));
    const listing = await files.list("", { depth: 3 });
    expect(listing.entries.map((entry) => [entry.path, entry.kind])).toEqual([
      ["a", "dir"],
      ["a/loop", "symlink"],
    ]);
  });

  it("cuts at maxEntries, and has no cap when none is asked for", async () => {
    for (let i = 0; i < 600; i++) await writeFile(path.join(root, `f${i}.txt`), "");
    const capped = await files.list("", { maxEntries: 500 });
    expect(capped.entries).toHaveLength(500);
    expect(capped.cut).toBe(true);
    const all = await files.list("");
    expect(all.entries).toHaveLength(600);
    expect(all.cut).toBe(false);
  });
});

describe("WorkspaceFiles writes racing other writers", () => {
  it("lets exactly one of two concurrent creates of one name succeed, and tells the other it exists", async () => {
    const results = await Promise.allSettled([
      files.write("same.txt", "first", { mustCreate: true }),
      files.write("same.txt", "second", { mustCreate: true }),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected.map((result) => (result.reason as { code: string }).code)).toEqual(["exists"]);
    expect(await readFile(path.join(root, "same.txt"), "utf8")).toBe(results[0]?.status === "fulfilled" ? "first" : "second");
  });

  it("refuses a save as conflict when the file changes while it is being written, and keeps the other writer's text", async () => {
    const target = path.join(root, "shared.txt");
    await writeFile(target, "v1");
    const seen = await files.read("shared.txt");
    beforeFirstIo(await realpath(root), () => {
      // An agent saves the same file in the same moment.
      writeFileSync(target, "agent");
      utimesSync(target, new Date(seen.mtimeMs + 5_000), new Date(seen.mtimeMs + 5_000));
    });
    const failure = await codeOf(files.write("shared.txt", "mine", { baseMtimeMs: seen.mtimeMs, mustExist: true }));
    expect(failure.code).toBe("conflict");
    expect(await readFile(target, "utf8")).toBe("agent");
    expect(readdirSync(root)).toEqual(["shared.txt"]);
  });

  it("never lets a reader see a short file while a large file is replaced", async () => {
    const size = 8 * 1024 * 1024;
    const large = new WorkspaceFiles(root, { maxReadBytes: 4 * size, maxWriteBytes: 4 * size });
    const target = path.join(root, "big.txt");
    await writeFile(target, "a".repeat(size));
    let done = false;
    const saving = large.write("big.txt", "b".repeat(size)).finally(() => { done = true; });
    const short: number[] = [];
    let reads = 0;
    while (!done) {
      const bytes = await readFile(target);
      reads += 1;
      if (bytes.length !== size || bytes[0] !== bytes[size - 1]) short.push(bytes.length);
    }
    await saving;
    expect(reads).toBeGreaterThan(0);
    expect(short).toEqual([]);
    expect((await readFile(target, "utf8")) === "b".repeat(size)).toBe(true);
    expect(readdirSync(root)).toEqual(["big.txt"]);
  });

  it("does not read through a file swapped for a symlink after its checks", async () => {
    const target = path.join(root, "swap.txt");
    const swap = () => {
      unlinkSync(target);
      symlinkSync(path.join(outside, "secret.txt"), target);
    };
    await writeFile(target, "harmless");
    beforeFirstIo(await realpath(root), swap);
    expect((await codeOf(files.read("swap.txt"))).message).toContain("swap.txt is a symbolic link; links are not followed");
    vi.restoreAllMocks();
    await rm(target);
    await writeFile(target, "harmless");
    beforeFirstIo(await realpath(root), swap);
    expect((await codeOf(files.readLines("swap.txt", { maxBytes: 1000 }))).message).toContain("swap.txt is a symbolic link; links are not followed");
  });

  it("does not move a file onto a name someone created after the check", async () => {
    await writeFile(path.join(root, "draft.txt"), "draft");
    const taken = path.join(root, "final.txt");
    beforeFirstIo(await realpath(root), () => writeFileSync(taken, "theirs"));
    expect((await codeOf(files.rename("draft.txt", "final.txt"))).code).toBe("exists");
    expect(await readFile(taken, "utf8")).toBe("theirs");
    expect(await readFile(path.join(root, "draft.txt"), "utf8")).toBe("draft");
  });

  it("refuses a save when the file becomes a symlink or a folder while the copy is written, and leaves what took its place", async () => {
    const target = path.join(root, "doc.txt");
    await writeFile(target, "v1");
    beforeFirstIo(await realpath(root), () => {
      unlinkSync(target);
      symlinkSync(path.join(outside, "secret.txt"), target);
    });
    const linked = await codeOf(files.write("doc.txt", "mine"));
    expect(linked).toEqual({ code: "invalid", message: "invalid: doc.txt is a symbolic link; links are not followed" });
    expect(await fsp.readlink(target)).toBe(path.join(outside, "secret.txt"));
    expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("top secret");
    expect(readdirSync(root)).toEqual(["doc.txt"]);

    vi.restoreAllMocks();
    await rm(target);
    await writeFile(target, "v1");
    beforeFirstIo(await realpath(root), () => {
      unlinkSync(target);
      mkdirSync(target);
      writeFileSync(path.join(target, "inside.txt"), "kept");
    });
    const folder = await codeOf(files.write("doc.txt", "mine"));
    expect(folder).toEqual({ code: "invalid", message: "invalid: doc.txt is a folder" });
    expect(await readFile(path.join(target, "inside.txt"), "utf8")).toBe("kept");
    expect(readdirSync(root)).toEqual(["doc.txt"]);
  });

  it("removes its copy and leaves the file as it was when the rename into place fails", async () => {
    const target = path.join(root, "doc.txt");
    await writeFile(target, "v1");
    vi.spyOn(fsp, "rename").mockRejectedValueOnce(Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${target}'`), { code: "EXDEV", errno: -18 }));
    const failure = await codeOf(files.write("doc.txt", "mine"));
    expect(failure).toEqual({ code: "invalid", message: "invalid: doc.txt: the server could not do this (EXDEV)" });
    expect(await readFile(target, "utf8")).toBe("v1");
    expect(readdirSync(root)).toEqual(["doc.txt"]);
  });

  it("keeps the mode of the file it replaces, and makes a new file as a direct create does", async () => {
    const target = path.join(root, "script.sh");
    await writeFile(target, "#!/bin/sh\n", { mode: 0o750 });
    await chmod(target, 0o750);
    await files.write("script.sh", "#!/bin/sh\necho hi\n");
    expect((await stat(target)).mode & 0o777).toBe(0o750);
    await writeFile(path.join(root, "direct.txt"), "x");
    await files.write("made.txt", "x");
    expect((await stat(path.join(root, "made.txt"))).mode & 0o777).toBe((await stat(path.join(root, "direct.txt"))).mode & 0o777);
  });
});

describe("WorkspaceFiles save copies", () => {
  const hour = 60 * 60 * 1000;
  const age = async (file: string, ms: number) => {
    const when = new Date(Date.now() - ms);
    await utimes(file, when, when);
  };

  it("never lists a save's copy, in progress or left behind", async () => {
    await writeFile(path.join(root, "notes.txt"), "n");
    await writeFile(path.join(root, ".kyoube-save-x"), "half");
    await mkdir(path.join(root, ".kyoube-save-dir"));
    await writeFile(path.join(root, ".kyoube-saved"), "a person's dot-file");
    expect((await files.list("")).entries.map((entry) => entry.name)).toEqual([".kyoube-saved", "notes.txt"]);
    expect((await files.list("", { depth: 2 })).entries.map((entry) => entry.name)).toEqual([".kyoube-saved", "notes.txt"]);
  });

  it("refuses a name kept for save copies, so the listing hides no one's file", async () => {
    await writeFile(path.join(root, "draft.txt"), "draft");
    const attempts: Array<() => Promise<unknown>> = [
      () => files.write(".kyoube-save-mine", "x"),
      () => files.write(".kyoube-save-mine", "x", { checkNewName: true }),
      () => files.write("sub/.kyoube-save-mine", "x"),
      () => files.mkdir(".kyoube-save-mine"),
      () => files.mkdir(".kyoube-save-mine", { checkNewName: true }),
      () => files.rename("draft.txt", ".kyoube-save-mine"),
    ];
    for (const attempt of attempts) {
      const failure = await codeOf(attempt());
      expect(failure.code).toBe("invalid");
      expect(failure.message).toContain(".kyoube-save-");
    }
    expect(readdirSync(root)).toEqual(["draft.txt"]);
  });

  it("removes its own copies left over an hour ago before a save, and nothing else", async () => {
    await writeFile(path.join(root, "notes.txt"), "v1");
    const stale = path.join(root, ".kyoube-save-0123456789abcdef");
    const fresh = path.join(root, ".kyoube-save-fedcba9876543210");
    const staleLink = path.join(root, ".kyoube-save-link");
    const staleDir = path.join(root, ".kyoube-save-folder");
    const otherDotFile = path.join(root, ".kyoube-other");
    await writeFile(stale, "crashed");
    await writeFile(fresh, "another save, now");
    await writeFile(otherDotFile, "mine");
    await symlink(path.join(outside, "secret.txt"), staleLink);
    await mkdir(staleDir);
    await writeFile(path.join(staleDir, "inside"), "kept");
    for (const entry of [stale, otherDotFile, staleDir]) await age(entry, 2 * hour);
    await fsp.lutimes(staleLink, new Date(Date.now() - 2 * hour), new Date(Date.now() - 2 * hour));
    await age(fresh, 10 * 60 * 1000);

    await files.write("notes.txt", "v2");

    expect(readdirSync(root).sort()).toEqual([".kyoube-other", ".kyoube-save-fedcba9876543210", ".kyoube-save-folder", ".kyoube-save-link", "notes.txt"]);
    expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("v2");
    expect(await readFile(path.join(staleDir, "inside"), "utf8")).toBe("kept");
    expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("top secret");
  });
});

describe("WorkspaceFiles errors from the file system", () => {
  // Permission bits do not stop root, so these cases only mean something for another user.
  const asRoot = process.getuid?.() === 0;

  it.skipIf(asRoot)("answers a read-only file, an unreadable file and a read-only folder as forbidden, without the server path", async () => {
    const target = path.join(root, "locked.txt");
    await writeFile(target, "keep");
    await chmod(target, 0o444);
    const write = await codeOf(files.write("locked.txt", "changed"));
    expect(write).toEqual({ code: "forbidden", message: "forbidden: locked.txt: permission denied on the server" });
    expect(await readFile(target, "utf8")).toBe("keep");
    expect(readdirSync(root)).toEqual(["locked.txt"]);
    await chmod(target, 0o000);
    expect(await codeOf(files.read("locked.txt"))).toEqual({ code: "forbidden", message: "forbidden: locked.txt: permission denied on the server" });
    await mkdir(path.join(root, "shut"));
    await chmod(path.join(root, "shut"), 0o555);
    const create = await codeOf(files.write("shut/new.txt", "x"));
    expect(create.code).toBe("forbidden");
    expect(create.message).not.toContain(base);
    await chmod(path.join(root, "shut"), 0o755);
  });

  it("refuses a new name of 100 CJK characters (300 bytes) before touching the disk", async () => {
    const name = "漢".repeat(100);
    const fresh = new WorkspaceFiles(path.join(base, "fresh"), { maxReadBytes: 1024, maxWriteBytes: 1024 });
    for (const attempt of [() => fresh.mkdir(name, { checkNewName: true }), () => fresh.rename("a.txt", name), () => fresh.write(name, "x", { checkNewName: true })]) {
      const failure = await codeOf(attempt());
      expect(failure.code).toBe("invalid");
      expect(failure.message).toContain("255 bytes");
    }
    // None got as far as creating the project folder, which any disk access for a write does first.
    await expect(stat(path.join(base, "fresh"))).rejects.toThrow("ENOENT");
  });

  it("refuses an assistant's file name of 300 bytes without a single call to the file system", async () => {
    const calls: string[] = [];
    for (const name of ["lstat", "stat", "realpath", "mkdir", "open", "access", "readdir", "writeFile", "rename"] as const) {
      const original = fsp[name] as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(fsp, name).mockImplementation(((...args: unknown[]) => {
        calls.push(name);
        return original.apply(fsp, args);
      }) as never);
    }
    const failure = await codeOf(files.write(`docs/${"漢".repeat(100)}`, "x", { checkNewName: true }));
    expect(failure).toEqual({ code: "invalid", message: "invalid: name must be at most 255 bytes; this one is 300" });
    expect(calls).toEqual([]);
  });

  it("maps each errno to the code a caller can act on, and never repeats the system's message", () => {
    const failed = (code: string) => Object.assign(new Error(`${code}: failed, open '/kyoubeai/instances/default/projects/c/p/_default/docs/a.md'`), { code, errno: -1, syscall: "open" });
    const cases: Array<[string, string]> = [
      ["EACCES", "forbidden"], ["EPERM", "forbidden"], ["ENOSPC", "limit"],
      ["ENAMETOOLONG", "invalid"], ["EINVAL", "invalid"], ["ENOTEMPTY", "invalid"], ["EISDIR", "invalid"],
      ["ENOENT", "not_found"], ["EEXIST", "exists"], ["ELOOP", "invalid"], ["EIO", "invalid"],
    ];
    for (const [errno, code] of cases) {
      const mapped = mapFsError(failed(errno), "docs/a.md");
      expect(mapped, errno).toBeInstanceOf(FilesError);
      expect(mapped.code, errno).toBe(code);
      expect(mapped.message, errno).toMatch(new RegExp(`^${code}: docs/a\\.md: `));
      expect(mapped.message, errno).not.toContain("/kyoubeai");
      expect(mapped.message, errno).not.toContain("failed, open");
    }
    // An errno it does not know answers with the bare code, as the service always has.
    expect(mapFsError(failed("EIO"), "docs/a.md").message).toBe("invalid: docs/a.md: the server could not do this (EIO)");
    expect(mapFsError(failed("EACCES"), "").message).toBe("forbidden: permission denied on the server");
    const own = new FilesError("conflict", "x changed");
    expect(mapFsError(own, "x")).toBe(own);
  });

  it("answers a name the file system refuses as invalid, without the server path", async () => {
    const failure = await codeOf(files.write("漢".repeat(100), "x", { checkNewName: true }));
    expect(failure.code).toBe("invalid");
    expect(failure.message).not.toContain(base);
  });
});
