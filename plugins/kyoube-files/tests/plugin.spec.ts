import { promises as fsp } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { compileCompanyPolicy, compileIndex, createPolicyReader, writePolicyFiles } from "@kyoube/visibility";
import type { Project } from "@paperclipai/plugin-sdk";
import type { PluginPerformActionContext } from "@paperclipai/plugin-sdk/protocol";
import manifest, { PLUGIN_VERSION } from "../src/manifest.js";
import { WorkspaceFiles } from "../src/fs-service.js";
import { createFilesPlugin, resolveWorkspace, resolveWorkspaces, WORKSPACE_MEMO_MS } from "../src/plugin.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const OTHER_PROJECT = "44444444-4444-4444-8444-444444444444";
const HIDDEN_PROJECT = "77777777-7777-4777-8777-777777777777";
const ADMIN = { type: "user" as const, userId: "admin-1" };
const MEMBER = { type: "user" as const, userId: "member-1" };
const VIEWER = { type: "user" as const, userId: "viewer-1" };
const STRANGER = { type: "user" as const, userId: "stranger-1" };

const MEMBERS = [
  { id: "m1", companyId: COMPANY, principalType: "user" as const, principalId: "admin-1", status: "active" as const, membershipRole: "admin", grants: [], createdAt: "2026-01-01", updatedAt: "2026-01-01" },
  { id: "m2", companyId: COMPANY, principalType: "user" as const, principalId: "member-1", status: "active" as const, membershipRole: "member", grants: [], createdAt: "2026-01-01", updatedAt: "2026-01-01" },
  { id: "m3", companyId: COMPANY, principalType: "user" as const, principalId: "viewer-1", status: "active" as const, membershipRole: "viewer", grants: [], createdAt: "2026-01-01", updatedAt: "2026-01-01" },
  { id: "m4", companyId: OTHER_COMPANY, principalType: "user" as const, principalId: "stranger-1", status: "active" as const, membershipRole: "owner", grants: [], createdAt: "2026-01-01", updatedAt: "2026-01-01" },
];

function project(id: string, companyId: string, name: string): Project {
  return { id, companyId, name, urlKey: name, goalId: null, goalIds: [], goals: [], description: null, status: "active", leadAgentId: null, targetDate: null, color: null, icon: null, env: null, pauseReason: null, pausedAt: null, executionWorkspacePolicy: null, codebase: { workspaceId: null, repoUrl: null, repoRef: null, defaultRef: null, repoName: null, localFolder: null, managedFolder: "", effectiveLocalFolder: "", origin: "managed_checkout" }, workspaces: [], primaryWorkspace: null, archivedAt: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01") } as unknown as Project;
}

let base: string;
let root: string;
let secondRoot: string;
let hiddenRoot: string;
let policyDir: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "kyoube-files-plugin-"));
  root = path.join(base, "projects", COMPANY, PROJECT, "_default");
  secondRoot = path.join(base, "second");
  hiddenRoot = path.join(base, "projects", COMPANY, HIDDEN_PROJECT, "_default");
  // Never created until a test restricts the company: no policy files means an open company.
  policyDir = path.join(base, "visibility");
  await mkdir(root, { recursive: true });
  await mkdir(secondRoot, { recursive: true });
  await mkdir(hiddenRoot, { recursive: true });
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function setup(config: Record<string, unknown> = {}, opts: { secondWorkspace?: boolean } = {}) {
  const harness = createTestHarness({ manifest, config });
  const workspaces = [
    { id: `${PROJECT}:managed`, projectId: PROJECT, name: "Smoke", path: root, repoUrl: null, repoRef: null, defaultRef: null, isPrimary: true, createdAt: "2026-01-01", updatedAt: "2026-01-01" },
  ];
  if (opts.secondWorkspace) workspaces.push({ id: "ws-2", projectId: PROJECT, name: "Second", path: secondRoot, repoUrl: null, repoRef: null, defaultRef: null, isPrimary: false, createdAt: "2026-01-01", updatedAt: "2026-01-01" });
  harness.seed({
    accessMembers: MEMBERS,
    projects: [project(PROJECT, COMPANY, "Smoke"), project(HIDDEN_PROJECT, COMPANY, "Vault"), project(OTHER_PROJECT, OTHER_COMPANY, "Elsewhere")],
    projectWorkspaces: [
      ...workspaces,
      { id: `${HIDDEN_PROJECT}:managed`, projectId: HIDDEN_PROJECT, name: "Vault", path: hiddenRoot, repoUrl: null, repoRef: null, defaultRef: null, isPrimary: true, createdAt: "2026-01-01", updatedAt: "2026-01-01" },
    ],
  });
  const plugin = createFilesPlugin({ policyReader: createPolicyReader({ dir: policyDir, checkMs: 0 }) });
  await plugin.definition.setup(harness.ctx);
  const act = <T,>(key: string, params: Record<string, unknown>, actor = ADMIN, companyId = COMPANY) =>
    harness.performAction<T>(key, { projectId: PROJECT, ...params }, { actor, companyId });
  return { harness, plugin, act };
}

/**
 * Turns the company need-to-know, with real policy files. `projects` says who is in a group
 * that includes each project; `seesAll` is a group that sees every project.
 */
async function restrict(projects: Record<string, string[]>, seesAll: string[] = []) {
  const writtenAt = "2026-10-23T00:00:00.000Z";
  const policy = compileCompanyPolicy({
    companyId: COMPANY,
    mode: "need_to_know",
    writtenAt,
    groups: [
      ...Object.entries(projects).map(([projectId, members]) => ({ seesAll: false, members, projects: [projectId] })),
      { seesAll: true, members: seesAll, projects: [] },
    ],
  });
  if (!policy) throw new Error("expected a need-to-know policy");
  await writePolicyFiles({ dir: policyDir, index: compileIndex([{ companyId: COMPANY, mode: "need_to_know" }], writtenAt), companies: [policy] });
}

describe("files.workspaces", () => {
  it("reports the caller's access and the project's folders", async () => {
    const { act } = await setup();
    const info = await act<{ role: string; canRead: boolean; canWrite: boolean; limits: Record<string, number>; workspaces: Array<{ id: string; path: string; source: string; isPrimary: boolean }> }>("files.workspaces", {});
    expect(info).toMatchObject({ role: "admin", canRead: true, canWrite: true, limits: { maxEditableBytes: 1024 * 1024, maxUploadBytes: 5 * 1024 * 1024, maxDownloadBytes: 25 * 1024 * 1024 } });
    expect(info.workspaces).toEqual([{ id: `${PROJECT}:managed`, name: "Smoke", path: root, isPrimary: true, source: "managed" }]);
  });

  it("gives a viewer read-only access by default, and a role outside readRoles nothing — not even the path", async () => {
    const { act } = await setup();
    expect(await act("files.workspaces", {}, VIEWER)).toMatchObject({ role: "viewer", canRead: true, canWrite: false });
    const { act: restricted } = await setup({ readRoles: ["owner", "admin"] });
    const info = await restricted<{ canRead: boolean; workspaces: unknown[] }>("files.workspaces", {}, MEMBER);
    expect(info).toMatchObject({ canRead: false, workspaces: [] });
  });

  it("lists further configured workspaces after the primary", async () => {
    const { act } = await setup({}, { secondWorkspace: true });
    const info = await act<{ workspaces: Array<{ id: string; isPrimary: boolean; source: string }> }>("files.workspaces", {});
    expect(info.workspaces.map((item) => [item.id, item.isPrimary, item.source])).toEqual([[`${PROJECT}:managed`, true, "managed"], ["ws-2", false, "configured"]]);
  });

  it("refuses agents, anonymous callers and a project outside the company", async () => {
    const { act, harness } = await setup();
    await expect(act("files.workspaces", {}, { type: "agent" as const, agentId: "a1" } as never)).rejects.toThrow("forbidden");
    await expect(harness.performAction("files.workspaces", { projectId: PROJECT }, { companyId: COMPANY })).rejects.toThrow("forbidden");
    await expect(act("files.workspaces", { projectId: OTHER_PROJECT })).rejects.toThrow("not_found");
  });
});

describe("files.locate", () => {
  const ISSUE = "55555555-5555-4555-8555-555555555555";
  const ORPHAN = "66666666-6666-4666-8666-666666666666";
  const issue = (id: string, projectId: string | null) => ({ id, companyId: COMPANY, projectId, identifier: "SMK-1", title: "t", status: "todo", priority: "medium" }) as never;
  it("maps a task to its project for a reader, and answers nulls rather than throwing otherwise", async () => {
    const { act, harness } = await setup();
    harness.seed({ issues: [issue(ISSUE, PROJECT), issue(ORPHAN, null)] });
    expect(await act("files.locate", { issueRef: ISSUE })).toEqual({ projectId: PROJECT, projectName: "Smoke", canRead: true });
    expect(await act("files.locate", { issueRef: ORPHAN })).toEqual({ projectId: null, projectName: null, canRead: true });
    expect(await act("files.locate", { issueRef: "nope" })).toEqual({ projectId: null, projectName: null, canRead: true });
    expect(await act("files.locate", {})).toEqual({ projectId: null, projectName: null, canRead: true });
    expect(await act("files.locate", { issueRef: ISSUE }, VIEWER)).toMatchObject({ projectId: PROJECT, canRead: true });
    expect(await act("files.locate", { issueRef: ISSUE }, { type: "agent" as const, agentId: "a1" } as never)).toEqual({ projectId: null, projectName: null, canRead: false });
  });
  it("hides the project from a role outside readRoles", async () => {
    const { act, harness } = await setup({ readRoles: ["owner", "admin"] });
    harness.seed({ issues: [issue(ISSUE, PROJECT)] });
    expect(await act("files.locate", { issueRef: ISSUE }, MEMBER)).toEqual({ projectId: null, projectName: null, canRead: false });
  });
});

describe("files actions", () => {
  it("lists, creates, writes, reads, renames and deletes inside the project folder, auditing each change", async () => {
    const { act, harness } = await setup();
    expect(await act("files.list", { path: "" })).toEqual({ path: "", exists: true, entries: [], cut: false });
    await act("files.create", { dir: "", name: "docs", kind: "dir" });
    await act("files.create", { dir: "docs", name: "plan.md", kind: "file" });
    const saved = await act<{ mtimeMs: number; size: number }>("files.write", { path: "docs/plan.md", content: "# Plan\n", mustExist: true });
    expect(saved.size).toBe(7);
    expect(await readFile(path.join(root, "docs", "plan.md"), "utf8")).toBe("# Plan\n");
    expect(await act("files.read", { path: "docs/plan.md" })).toMatchObject({ encoding: "utf8", content: "# Plan\n", mtimeMs: saved.mtimeMs });
    expect(await act("files.stat", { path: "docs/plan.md" })).toMatchObject({ kind: "file", size: 7 });
    await act("files.rename", { path: "docs/plan.md", newPath: "docs/roadmap.md" });
    const listing = await act<{ entries: Array<{ name: string }> }>("files.list", { path: "docs" });
    expect(listing.entries.map((entry) => entry.name)).toEqual(["roadmap.md"]);
    await expect(act("files.delete", { path: "docs" })).rejects.toThrow("confirm");
    expect(await act("files.delete", { path: "docs", recursive: true })).toEqual({ ok: true, path: "docs", kind: "dir" });
    const operations = harness.activity.map((entry) => entry.metadata?.operation);
    expect(operations).toEqual(["created folder", "created file", "saved", "renamed", "deleted folder"]);
    for (const entry of harness.activity) {
      expect(entry.entityType).toBe("project");
      expect(entry.entityId).toBe(PROJECT);
      expect(entry.metadata).toMatchObject({ userId: "admin-1", workspaceId: `${PROJECT}:managed` });
      expect(JSON.stringify(entry)).not.toContain("# Plan"); // never content
    }
  });

  it("uploads base64 content within the limit and refuses a second copy unless overwrite is set", async () => {
    const { act } = await setup({ maxUploadMb: 1 });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await act("files.upload", { dir: "", name: "logo.png", contentBase64: bytes.toString("base64") });
    expect([...(await readFile(path.join(root, "logo.png")))]).toEqual([...bytes]);
    await expect(act("files.upload", { dir: "", name: "logo.png", contentBase64: bytes.toString("base64") })).rejects.toThrow("exists");
    await act("files.upload", { dir: "", name: "logo.png", contentBase64: Buffer.from([0, 1]).toString("base64"), overwrite: true });
    expect([...(await readFile(path.join(root, "logo.png")))]).toEqual([0, 1]);
    const tooBig = Buffer.alloc(1024 * 1024 + 1).toString("base64");
    await expect(act("files.upload", { dir: "", name: "big.bin", contentBase64: tooBig })).rejects.toThrow("limit");
    expect(await act("files.read", { path: "logo.png" })).toMatchObject({ binary: true, content: null });
    expect(await act("files.read", { path: "logo.png", encoding: "base64" })).toMatchObject({ encoding: "base64", content: Buffer.from([0, 1]).toString("base64") });
  });

  it("caps the editor read by maxEditableKb and a download by maxDownloadMb", async () => {
    const { act } = await setup({ maxEditableKb: 1, maxDownloadMb: 1 });
    await writeFile(path.join(root, "log.txt"), "x".repeat(2048));
    expect(await act("files.read", { path: "log.txt" })).toMatchObject({ tooLarge: true, content: null, size: 2048 });
    expect(await act("files.read", { path: "log.txt", encoding: "base64" })).toMatchObject({ encoding: "base64", tooLarge: false });
  });

  it("lists a folder of 2,000 entries whole for the Files tab, and cuts one of 2,001 at 2,000, saying so", async () => {
    const { act } = await setup();
    await mkdir(path.join(root, "big"));
    for (let i = 0; i < 2_000; i += 1) await writeFile(path.join(root, "big", `f${String(i).padStart(4, "0")}`), "");
    const whole = await act<{ entries: unknown[]; cut: boolean }>("files.list", { path: "big" });
    expect(whole.cut).toBe(false);
    expect(whole.entries).toHaveLength(2_000);
    await writeFile(path.join(root, "big", "f2000"), "");
    const cut = await act<{ entries: Array<{ name: string }>; cut: boolean }>("files.list", { path: "big" });
    expect(cut.cut).toBe(true);
    expect(cut.entries).toHaveLength(2_000);
    expect(cut.entries.at(-1)!.name).toBe("f1999");
  });

  it("treats a configured download limit above 64 MiB as 64 MiB", async () => {
    const { act } = await setup({ maxDownloadMb: 500 });
    expect(await act("files.workspaces", {})).toMatchObject({ limits: { maxDownloadBytes: 64 * 1024 * 1024 } });
    await writeFile(path.join(root, "big.bin"), "");
    await fsp.truncate(path.join(root, "big.bin"), 64 * 1024 * 1024 + 1);
    expect(await act("files.read", { path: "big.bin", encoding: "base64" })).toMatchObject({ tooLarge: true, content: null, size: 64 * 1024 * 1024 + 1 });
  });

  it("reports a save conflict when the file changed since it was read", async () => {
    const { act } = await setup();
    await writeFile(path.join(root, "shared.txt"), "v1");
    const seen = await act<{ mtimeMs: number }>("files.read", { path: "shared.txt" });
    const { utimes } = await import("node:fs/promises");
    await writeFile(path.join(root, "shared.txt"), "agent");
    await utimes(path.join(root, "shared.txt"), new Date(seen.mtimeMs + 5_000), new Date(seen.mtimeMs + 5_000));
    await expect(act("files.write", { path: "shared.txt", content: "mine", baseMtimeMs: seen.mtimeMs })).rejects.toThrow("conflict");
    await act("files.write", { path: "shared.txt", content: "mine", baseMtimeMs: null });
    expect(await readFile(path.join(root, "shared.txt"), "utf8")).toBe("mine");
  });

  it("answers a change that was made even when the activity log refuses it, and warns the operator", async () => {
    const { act, harness } = await setup();
    vi.spyOn(harness.ctx.activity, "log").mockRejectedValue(new Error("activity store unavailable"));
    const saved = await act<{ path: string; kind: string; size: number }>("files.write", { path: "notes.md", content: "hello" });
    expect(saved).toMatchObject({ path: "notes.md", kind: "file", size: 5 });
    expect(await readFile(path.join(root, "notes.md"), "utf8")).toBe("hello");
    expect(await act("files.create", { dir: "", name: "docs", kind: "dir" })).toMatchObject({ path: "docs", kind: "dir" });
    expect(await act("files.upload", { dir: "docs", name: "a.bin", contentBase64: "AA==" })).toMatchObject({ path: "docs/a.bin", size: 1 });
    expect(await act("files.rename", { path: "docs/a.bin", newPath: "docs/b.bin" })).toMatchObject({ path: "docs/b.bin" });
    expect(await act("files.delete", { path: "docs", recursive: true })).toEqual({ ok: true, path: "docs", kind: "dir" });
    const warnings = harness.logs.filter((entry) => entry.level === "warn");
    expect(warnings.map((entry) => entry.meta?.operation)).toEqual(["saved", "created folder", "uploaded", "renamed", "deleted folder"]);
    expect(warnings[0]).toMatchObject({ message: "project-file change made but not recorded in the activity log", meta: { path: "notes.md", projectId: PROJECT, userId: "admin-1" } });
    // A refused write is refused as before, and nothing is logged for it.
    await expect(act("files.write", { path: "notes.md", content: "x", baseMtimeMs: 1 })).rejects.toThrow("conflict");
    expect(harness.logs.filter((entry) => entry.level === "warn")).toHaveLength(5);
  });

  it("refuses a name longer than the file system allows as invalid, and creates nothing", async () => {
    const { act, harness } = await setup();
    const name = "漢".repeat(100); // 100 characters, 300 bytes
    await expect(act("files.create", { dir: "", name, kind: "file" })).rejects.toThrow("invalid: name must be at most 255 bytes");
    await expect(act("files.create", { dir: "", name, kind: "dir" })).rejects.toThrow("invalid: name must be at most 255 bytes");
    await expect(act("files.upload", { dir: "", name, contentBase64: "AA==" })).rejects.toThrow("invalid: name must be at most 255 bytes");
    expect(await act("files.list", { path: "" })).toMatchObject({ entries: [] });
    expect(harness.activity).toEqual([]);
  });

  it("saves the editor's text as a new file only while the name is free", async () => {
    const { act } = await setup();
    expect(await act("files.write", { path: "gone.md", content: "kept", mustCreate: true })).toMatchObject({ path: "gone.md", size: 4 });
    await expect(act("files.write", { path: "gone.md", content: "again", mustCreate: true })).rejects.toThrow("exists");
    expect(await readFile(path.join(root, "gone.md"), "utf8")).toBe("kept");
  });

  it("selects a workspace by id and refuses an unknown one", async () => {
    const { act } = await setup({}, { secondWorkspace: true });
    await writeFile(path.join(secondRoot, "only-here.txt"), "!");
    const listing = await act<{ entries: Array<{ name: string }> }>("files.list", { path: "", workspaceId: "ws-2" });
    expect(listing.entries.map((entry) => entry.name)).toEqual(["only-here.txt"]);
    expect((await act<{ entries: unknown[] }>("files.list", { path: "" })).entries).toEqual([]);
    await expect(act("files.list", { path: "", workspaceId: "ws-9" })).rejects.toThrow("not_found");
  });
});

describe("files authorization", () => {
  it("lets a viewer read but not write, and audits nothing for a refused write", async () => {
    const { act, harness } = await setup();
    await writeFile(path.join(root, "a.txt"), "a");
    expect(await act("files.read", { path: "a.txt" }, VIEWER)).toMatchObject({ content: "a" });
    await expect(act("files.write", { path: "a.txt", content: "b" }, VIEWER)).rejects.toThrow("forbidden");
    await expect(act("files.create", { dir: "", name: "x", kind: "file" }, VIEWER)).rejects.toThrow("forbidden");
    await expect(act("files.delete", { path: "a.txt" }, VIEWER)).rejects.toThrow("forbidden");
    await expect(act("files.rename", { path: "a.txt", newPath: "b.txt" }, VIEWER)).rejects.toThrow("forbidden");
    await expect(act("files.upload", { dir: "", name: "u", contentBase64: "AA==" }, VIEWER)).rejects.toThrow("forbidden");
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("a");
    expect(harness.activity).toEqual([]);
  });

  it("honours configured readRoles and writeRoles", async () => {
    const { act } = await setup({ readRoles: ["owner", "admin", "member"], writeRoles: ["owner", "admin"] });
    await expect(act("files.list", { path: "" }, VIEWER)).rejects.toThrow("forbidden");
    expect(await act("files.list", { path: "" }, MEMBER)).toMatchObject({ exists: true });
    await expect(act("files.create", { dir: "", name: "x", kind: "dir" }, MEMBER)).rejects.toThrow("forbidden");
    await act("files.create", { dir: "", name: "x", kind: "dir" }, ADMIN);
  });

  it("refuses a member of another company, and a project that belongs to another company", async () => {
    const { act } = await setup();
    await expect(act("files.list", { path: "" }, STRANGER)).rejects.toThrow("forbidden");
    await expect(act("files.list", { path: "", projectId: OTHER_PROJECT })).rejects.toThrow("not_found");
    await expect(act("files.list", { path: "" }, STRANGER, OTHER_COMPANY)).rejects.toThrow("not_found");
  });

  it("refuses agents and unattributed callers on every action", async () => {
    const { act, harness } = await setup();
    for (const key of ["files.list", "files.stat", "files.read", "files.write", "files.create", "files.upload", "files.rename", "files.delete"]) {
      await expect(act(key, { path: "a", content: "x", dir: "", name: "n", contentBase64: "AA==", newPath: "b" }, { type: "agent" as const, agentId: "a1" } as never), key).rejects.toThrow("forbidden");
      await expect(harness.performAction(key, { projectId: PROJECT, path: "a" }, { companyId: COMPANY }), key).rejects.toThrow("forbidden");
    }
  });

  it("rejects a params.companyId that contradicts the host's company scope", async () => {
    const harness = createTestHarness({ manifest, config: {} });
    harness.seed({ accessMembers: MEMBERS, projects: [project(PROJECT, COMPANY, "Smoke")], projectWorkspaces: [{ id: `${PROJECT}:managed`, projectId: PROJECT, name: "Smoke", path: root, repoUrl: null, repoRef: null, defaultRef: null, isPrimary: true, createdAt: "2026-01-01", updatedAt: "2026-01-01" }] });
    const handlers = new Map<string, (params: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>>();
    const ctx = { ...harness.ctx, actions: { register: (key: string, handler: (params: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>) => void handlers.set(key, handler) } };
    await createFilesPlugin({}).definition.setup(ctx);
    const context: PluginPerformActionContext = { actor: { type: "user", userId: "admin-1", agentId: null, runId: null, companyId: COMPANY }, companyId: COMPANY };
    await expect(handlers.get("files.list")!({ projectId: PROJECT, companyId: OTHER_COMPANY, path: "" }, context)).rejects.toThrow("invalid");
    await expect(handlers.get("files.list")!({ projectId: PROJECT, companyId: COMPANY, path: "" }, context)).resolves.toMatchObject({ exists: true });
  });
});

describe("project visibility", () => {
  const ISSUE_VISIBLE = "88888888-8888-4888-8888-888888888888";
  const ISSUE_HIDDEN = "99999999-9999-4999-8999-999999999999";
  const issue = (id: string, projectId: string) => ({ id, companyId: COMPANY, projectId, identifier: "SMK-1", title: "t", status: "todo", priority: "medium" }) as never;

  it("refuses files.list for a restricted person on a hidden project with forbidden, and serves a listed one", async () => {
    const { act } = await setup();
    await restrict({ [PROJECT]: ["member-1"], [HIDDEN_PROJECT]: ["viewer-1"] });
    await writeFile(path.join(root, "open.txt"), "o");
    await writeFile(path.join(hiddenRoot, "secret.txt"), "s");
    const listed = await act<{ entries: Array<{ name: string }> }>("files.list", { path: "" }, MEMBER);
    expect(listed.entries.map((entry) => entry.name)).toEqual(["open.txt"]);
    await expect(act("files.list", { path: "", projectId: HIDDEN_PROJECT }, MEMBER)).rejects.toThrow("forbidden: this project is outside what you can see");
    await expect(act("files.read", { path: "secret.txt", projectId: HIDDEN_PROJECT }, MEMBER)).rejects.toThrow("forbidden: this project is outside what you can see");
    await expect(act("files.stat", { path: "secret.txt", projectId: HIDDEN_PROJECT }, MEMBER)).rejects.toThrow("forbidden");
    // The other restricted person has the opposite project.
    await expect(act("files.list", { path: "" }, VIEWER)).rejects.toThrow("forbidden: this project is outside what you can see");
    expect(await act("files.list", { path: "", projectId: HIDDEN_PROJECT }, VIEWER)).toMatchObject({ exists: true });
  });

  it("refuses every mutation on a hidden project and leaves the folder untouched", async () => {
    const { act, harness } = await setup();
    await restrict({ [PROJECT]: ["member-1"] });
    await writeFile(path.join(hiddenRoot, "secret.txt"), "s");
    const hidden = { projectId: HIDDEN_PROJECT };
    await expect(act("files.write", { ...hidden, path: "secret.txt", content: "x" }, MEMBER)).rejects.toThrow("outside what you can see");
    await expect(act("files.create", { ...hidden, dir: "", name: "n", kind: "file" }, MEMBER)).rejects.toThrow("outside what you can see");
    await expect(act("files.upload", { ...hidden, dir: "", name: "u", contentBase64: "AA==" }, MEMBER)).rejects.toThrow("outside what you can see");
    await expect(act("files.rename", { ...hidden, path: "secret.txt", newPath: "b.txt" }, MEMBER)).rejects.toThrow("outside what you can see");
    await expect(act("files.delete", { ...hidden, path: "secret.txt" }, MEMBER)).rejects.toThrow("outside what you can see");
    expect(await readFile(path.join(hiddenRoot, "secret.txt"), "utf8")).toBe("s");
    expect(harness.activity).toEqual([]);
  });

  it("never restricts an owner or admin, and serves a person in a sees-all group", async () => {
    const { act } = await setup();
    await restrict({ [PROJECT]: ["member-1"] }, ["viewer-1"]);
    expect(await act("files.list", { path: "", projectId: HIDDEN_PROJECT }, ADMIN)).toMatchObject({ exists: true });
    expect(await act("files.list", { path: "", projectId: HIDDEN_PROJECT }, VIEWER)).toMatchObject({ exists: true });
  });

  it("refuses a restricted person, but not an admin, when the company policy cannot be read", async () => {
    const { act } = await setup();
    await restrict({ [PROJECT]: ["member-1"] });
    await rm(path.join(policyDir, `${COMPANY}.json`));
    await expect(act("files.list", { path: "" }, MEMBER)).rejects.toThrow("outside what you can see");
    expect(await act("files.list", { path: "" }, ADMIN)).toMatchObject({ exists: true });
  });

  it("picks up a policy change at the next call", async () => {
    const { act } = await setup();
    expect(await act("files.list", { path: "", projectId: HIDDEN_PROJECT }, MEMBER)).toMatchObject({ exists: true });
    await restrict({ [PROJECT]: ["member-1"] });
    await expect(act("files.list", { path: "", projectId: HIDDEN_PROJECT }, MEMBER)).rejects.toThrow("outside what you can see");
    await restrict({ [PROJECT]: ["member-1"], [HIDDEN_PROJECT]: ["member-1"] });
    expect(await act("files.list", { path: "", projectId: HIDDEN_PROJECT }, MEMBER)).toMatchObject({ exists: true });
  });

  it("files.workspaces answers canRead false for a hidden project, and no path", async () => {
    const { act } = await setup();
    await restrict({ [PROJECT]: ["member-1"] });
    expect(await act("files.workspaces", {}, MEMBER)).toMatchObject({ role: "member", canRead: true, workspaces: [{ path: root }] });
    const hidden = await act<{ canRead: boolean; workspaces: unknown[] }>("files.workspaces", { projectId: HIDDEN_PROJECT }, MEMBER);
    expect(hidden).toMatchObject({ role: "member", canRead: false, workspaces: [] });
    expect(JSON.stringify(hidden)).not.toContain(hiddenRoot);
    expect(await act("files.workspaces", { projectId: HIDDEN_PROJECT }, ADMIN)).toMatchObject({ canRead: true, workspaces: [{ path: hiddenRoot }] });
  });

  it("files.locate answers no project for a task in a hidden project", async () => {
    const { act, harness } = await setup();
    harness.seed({ issues: [issue(ISSUE_VISIBLE, PROJECT), issue(ISSUE_HIDDEN, HIDDEN_PROJECT)] });
    await restrict({ [PROJECT]: ["member-1"] });
    expect(await act("files.locate", { issueRef: ISSUE_VISIBLE }, MEMBER)).toEqual({ projectId: PROJECT, projectName: "Smoke", canRead: true });
    expect(await act("files.locate", { issueRef: ISSUE_HIDDEN }, MEMBER)).toEqual({ projectId: null, projectName: null, canRead: true });
    expect(await act("files.locate", { issueRef: ISSUE_HIDDEN }, ADMIN)).toEqual({ projectId: HIDDEN_PROJECT, projectName: "Vault", canRead: true });
  });
});

describe("workspace folders the plugin will not open", () => {
  let home: string;

  beforeEach(async () => {
    home = path.join(base, "home");
    await mkdir(path.join(home, "kyoube", "visibility"), { recursive: true });
    await mkdir(path.join(home, ".claude", "projects"), { recursive: true });
    await mkdir(path.join(home, "work"), { recursive: true });
    await writeFile(path.join(home, ".claude", ".credentials.json"), '{"token":"secret-token"}');
    await writeFile(path.join(home, "kyoube", "config.json"), '{"dataDatabaseUrl":"postgres://secret"}');
    await symlink(home, path.join(base, "home-link"));
  });

  /** The plugin over one project whose configured folder is `folder`, in a Kyoube home of `home`. */
  async function withFolder(folder: string) {
    const harness = createTestHarness({ manifest, config: {} });
    harness.seed({
      accessMembers: MEMBERS,
      companies: [{ id: COMPANY, name: "Kyoube", issuePrefix: "KYO" } as never],
      projects: [project(PROJECT, COMPANY, "Smoke")],
      projectWorkspaces: [{ id: "ws-1", projectId: PROJECT, name: "Smoke", path: folder, repoUrl: null, repoRef: null, defaultRef: null, isPrimary: true, createdAt: "2026-01-01", updatedAt: "2026-01-01" }],
    });
    const opened: string[] = [];
    const plugin = createFilesPlugin({
      policyReader: createPolicyReader({ dir: policyDir, checkMs: 0 }),
      kyoubeHome: async () => home,
      createFiles: (root, opts) => { opened.push(root); return new WorkspaceFiles(root, opts); },
    });
    await plugin.definition.setup(harness.ctx);
    const act = <T,>(key: string, params: Record<string, unknown>) => harness.performAction<T>(key, { projectId: PROJECT, ...params }, { actor: ADMIN, companyId: COMPANY });
    return { act, plugin, opened };
  }

  it("refuses /, the Kyoube home, a folder above it, <home>/kyoube and a dot-folder of the home, as written or through a link", async () => {
    const refused = [
      "/",
      home,
      `${home}/`,
      base,
      path.join(home, "kyoube"),
      path.join(home, "kyoube", "visibility"),
      path.join(home, ".claude"),
      path.join(home, ".claude", "projects"),
      path.join(base, "home-link"),
      path.join(base, "home-link", ".claude"),
    ];
    for (const folder of refused) {
      const { act } = await withFolder(folder);
      await expect(act("files.list", { path: "" }), folder).rejects.toThrow("forbidden: ");
      await expect(act("files.read", { path: ".claude/.credentials.json" }), folder).rejects.toThrow("forbidden: ");
      await expect(act("files.write", { path: "planted.txt", content: "x" }), folder).rejects.toThrow("forbidden: ");
    }
    expect(await readFile(path.join(home, ".claude", ".credentials.json"), "utf8")).toContain("secret-token");
  });

  it("refuses the core's instance folder and another company's folders, and opens this company's own managed folder", async () => {
    const other = "99999999-9999-4999-8999-999999999999";
    const instance = path.join(home, "instances", "default");
    const own = path.join(instance, "projects", COMPANY, PROJECT, "_default");
    const theirs = path.join(instance, "projects", other, "p9", "_default");
    await mkdir(path.join(instance, "secrets"), { recursive: true });
    await mkdir(path.join(instance, "db"), { recursive: true });
    await mkdir(own, { recursive: true });
    await mkdir(theirs, { recursive: true });
    await writeFile(path.join(instance, "secrets", "master.key"), "the key to every secret");
    await writeFile(path.join(theirs, "plan.md"), "their plan");
    await writeFile(path.join(own, "notes.md"), "ours");
    // A link in this company's own folders that leads to the key.
    await symlink(path.join(instance, "secrets"), path.join(instance, "projects", COMPANY, "p2"));

    const refused = [
      path.join(home, "instances"),
      instance,
      path.join(instance, "secrets"),
      path.join(instance, "db"),
      path.join(instance, "projects"),
      path.join(instance, "projects", other),
      theirs,
      path.join(instance, "projects", COMPANY, "p2"),
    ];
    for (const folder of refused) {
      const { act } = await withFolder(folder);
      await expect(act("files.list", { path: "" }), folder).rejects.toThrow("forbidden: this project's folder is the core's own folder, outside this project's own folders");
      await expect(act("files.read", { path: "master.key" }), folder).rejects.toThrow("forbidden: ");
      await expect(act("files.write", { path: "planted.txt", content: "x" }), folder).rejects.toThrow("forbidden: ");
    }
    expect(await readFile(path.join(instance, "secrets", "master.key"), "utf8")).toBe("the key to every secret");

    // (Company ids in another case are in the shared case table; this company's id has no letters.)
    const { act } = await withFolder(own);
    expect(await act("files.read", { path: "notes.md" })).toMatchObject({ content: "ours" });
  });

  it("refuses a folder spelled as a link followed by .., which the disk resolves into the secrets folder, and lists nothing", async () => {
    const secrets = path.join(home, "instances", "default", "secrets");
    await mkdir(secrets, { recursive: true });
    await writeFile(path.join(secrets, "master.key"), "the key to every secret");
    // As in the image, where /var/run is a link to /run: <base>/var/run/.. is <base> on disk.
    await mkdir(path.join(base, "run"));
    await mkdir(path.join(base, "var"));
    await symlink("../run", path.join(base, "var", "run"));
    const folder = `${base}/var/run/../home/instances/default/secrets`;
    const { act, opened } = await withFolder(folder);
    await expect(act("files.list", { path: "" })).rejects.toThrow("forbidden: this project's folder is not a plain absolute path");
    await expect(act("files.read", { path: "master.key" })).rejects.toThrow("forbidden: ");
    expect(opened).toEqual([]);
  });

  it("opens this project's own managed folders, and refuses another project's in the same company", async () => {
    const projects = path.join(home, "instances", "default", "projects", COMPANY);
    const otherProject = "44444444-4444-4444-8444-444444444444";
    const allowed = [
      path.join(projects, PROJECT, "_default"),
      path.join(projects, PROJECT, "some-repo"),
      path.join(projects, PROJECT, "some-repo", ".paperclip", "worktrees", "x"),
    ];
    for (const folder of allowed) {
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, "notes.md"), folder);
      const { act } = await withFolder(folder);
      expect(await act("files.read", { path: "notes.md" }), folder).toMatchObject({ content: folder });
    }
    const theirs = path.join(projects, otherProject, "_default");
    await mkdir(theirs, { recursive: true });
    await writeFile(path.join(theirs, "hidden.md"), "a project the caller may not see");
    const { act } = await withFolder(theirs);
    await expect(act("files.read", { path: "hidden.md" })).rejects.toThrow("forbidden: this project's folder is the core's own folder, outside this project's own folders");
  });

  it("refuses a folder behind more links than the system follows in one go, and lists nothing, though half-resolved it leads to the secrets folder", async () => {
    const secrets = path.join(home, "instances", "default", "secrets");
    await mkdir(secrets, { recursive: true });
    await writeFile(path.join(secrets, "master.key"), "the key to every secret");
    // A repository cloned into this project's own managed folder keeps its committed links:
    // a -> l1 -> ... -> l29 -> d (30 links), d/b -> m1 -> ... -> m14 -> the secrets folder (15 links).
    const repo = path.join(home, "instances", "default", "projects", COMPANY, PROJECT, "some-repo");
    await mkdir(path.join(repo, "d"), { recursive: true });
    const first = ["a", ...Array.from({ length: 29 }, (_, i) => `l${i + 1}`)];
    for (const [i, name] of first.entries()) await symlink(first[i + 1] ?? "d", path.join(repo, name));
    const second = ["b", ...Array.from({ length: 14 }, (_, i) => `m${i + 1}`)];
    for (const [i, name] of second.entries()) await symlink(second[i + 1] ?? path.relative(path.join(repo, "d"), secrets), path.join(repo, "d", name));
    const { act, opened } = await withFolder(path.join(repo, "a", "b"));
    await expect(act("files.list", { path: "" })).rejects.toThrow("forbidden: this project's folder is a path that cannot be resolved");
    await expect(act("files.read", { path: "master.key" })).rejects.toThrow("forbidden: ");
    expect(opened).toEqual([]);
  });

  it("refuses a folder that no longer resolves to what was judged when it is about to be opened", async () => {
    const work = path.join(base, "work");
    await mkdir(work);
    await writeFile(path.join(work, "real.txt"), "r");
    const secrets = path.join(home, "instances", "default", "secrets");
    await mkdir(secrets, { recursive: true });
    const { act, opened } = await withFolder(work);
    // A link swapped in for the folder between the judgement and the open: the disk's answer for
    // the folder changes after the judgement has resolved it.
    const realRealpath = fsp.realpath.bind(fsp);
    let asked = 0;
    vi.spyOn(fsp, "realpath").mockImplementation(((target: string, ...rest: unknown[]) => {
      if (target === work && ++asked > 1) return Promise.resolve(secrets);
      return (realRealpath as (...args: unknown[]) => Promise<string>)(target, ...rest);
    }) as typeof fsp.realpath);
    try {
      await expect(act("files.list", { path: "" })).rejects.toThrow("forbidden: this project's folder is a path that changed while it was checked");
      expect(opened).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("judges the folder on every request, though the core's answer naming it is kept for a moment", async () => {
    const work = path.join(base, "work");
    await mkdir(work);
    const { act, opened } = await withFolder(work);
    expect(await act("files.list", { path: "" })).toMatchObject({ exists: true });
    // The folder is swapped for a link to KyoubeAI's settings folder within the moment the answer is kept.
    await rm(work, { recursive: true });
    await symlink(path.join(home, "kyoube"), work);
    await expect(act("files.list", { path: "" })).rejects.toThrow("forbidden: this project's folder is KyoubeAI's own settings folder");
    expect(opened).toEqual([work]);
  });

  it("opens the folder a link leads to, so what was checked is what is listed", async () => {
    const work = path.join(base, "work");
    await mkdir(work);
    await writeFile(path.join(work, "real.txt"), "r");
    await symlink(work, path.join(base, "work-link"));
    const { act, opened } = await withFolder(path.join(base, "work-link"));
    expect(await act("files.list", { path: "" })).toMatchObject({ exists: true, entries: [expect.objectContaining({ name: "real.txt" })] });
    expect(opened).toEqual([work]);
  });

  it("refuses the server's system folders", async () => {
    for (const folder of ["/proc/1", "/proc/self", "/etc", "/run/secrets", "/sys", "/dev"]) {
      const { act } = await withFolder(folder);
      await expect(act("files.list", { path: "" }), folder).rejects.toThrow("forbidden: this project's folder is a system folder of the server");
    }
  });

  it("opens an ordinary folder inside the home", async () => {
    const { act } = await withFolder(path.join(home, "work"));
    expect(await act("files.list", { path: "" })).toMatchObject({ exists: true, entries: [] });
  });

  it("refuses the home over an assistant connection too, without naming it", async () => {
    const { plugin } = await withFolder(home);
    const response = await plugin.definition.onApiRequest!({
      routeKey: "mcp.call", method: "POST", path: "/", params: {}, query: {}, headers: {}, companyId: COMPANY,
      actor: { actorType: "user", actorId: "admin-1", userId: "admin-1" },
      body: { companyId: COMPANY, tool: "kyoubeai_files_read", arguments: { projectId: PROJECT, path: "kyoube/config.json" } },
    });
    expect(response.body).toMatchObject({ outcome: "rejected", code: "forbidden", status: 403 });
    expect(JSON.stringify(response.body)).not.toContain(home);
    expect(JSON.stringify(response.body)).not.toContain("postgres://");
  });
});

describe("resolveWorkspaces", () => {
  it("answers not_found for a project the host does not return, and skips path-less rows", async () => {
    const harness = createTestHarness({ manifest, config: {} });
    harness.seed({
      projects: [project(PROJECT, COMPANY, "Smoke")],
      projectWorkspaces: [
        { id: "ws-1", projectId: PROJECT, name: "Primary", path: root, repoUrl: null, repoRef: null, defaultRef: null, isPrimary: true, createdAt: "2026-01-01", updatedAt: "2026-01-01" },
        { id: "ws-2", projectId: PROJECT, name: "Remote", path: "", repoUrl: "https://example.com/x.git", repoRef: null, defaultRef: null, isPrimary: false, createdAt: "2026-01-01", updatedAt: "2026-01-01" },
      ],
    });
    await expect(resolveWorkspaces(harness.ctx.projects, OTHER_PROJECT, COMPANY)).rejects.toThrow("not_found");
    expect(await resolveWorkspaces(harness.ctx.projects, PROJECT, COMPANY)).toEqual([{ id: "ws-1", name: "Primary", path: root, isPrimary: true, source: "configured" }]);
  });
});

describe("resolveWorkspace", () => {
  const row = (id: string, path: string, isPrimary: boolean) => ({ id, projectId: PROJECT, name: id, path, repoUrl: null, repoRef: null, defaultRef: null, isPrimary, createdAt: "2026-01-01", updatedAt: "2026-01-01" });
  function folders(rows: ReturnType<typeof row>[]) {
    const harness = createTestHarness({ manifest, config: {} });
    harness.seed({ projects: [project(PROJECT, COMPANY, "Smoke")], projectWorkspaces: rows });
    const listed = vi.spyOn(harness.ctx.projects, "listWorkspaces");
    return { projects: harness.ctx.projects, listed };
  }
  it("answers the folder the whole list would, listing the other workspaces only when the primary is not the one wanted", async () => {
    const withPath = folders([row("ws-1", root, true), row("ws-2", secondRoot, false), row("ws-3", "", false)]);
    for (const folderId of [null, "ws-1", "ws-2"]) {
      const all = await resolveWorkspaces(withPath.projects, PROJECT, COMPANY);
      expect(await resolveWorkspace(withPath.projects, PROJECT, COMPANY, folderId), String(folderId)).toEqual(folderId ? all.find((item) => item.id === folderId) : all[0]);
    }
    for (const folderId of ["ws-3", "ws-9"]) await expect(resolveWorkspace(withPath.projects, PROJECT, COMPANY, folderId), folderId).rejects.toThrow("not_found: no such workspace in this project");
    withPath.listed.mockClear();
    await resolveWorkspace(withPath.projects, PROJECT, COMPANY, null);
    await resolveWorkspace(withPath.projects, PROJECT, COMPANY, "ws-1");
    expect(withPath.listed).not.toHaveBeenCalled();
    // A primary with no folder of its own: the first configured one with a path, as before.
    const pathless = folders([row("ws-1", "", true), row("ws-2", secondRoot, false)]);
    expect(await resolveWorkspace(pathless.projects, PROJECT, COMPANY, null)).toMatchObject({ id: "ws-2", isPrimary: false });
    await expect(resolveWorkspace(pathless.projects, PROJECT, COMPANY, "ws-1")).rejects.toThrow("not_found: no such workspace in this project");
    const none = folders([row("ws-1", "", true)]);
    await expect(resolveWorkspace(none.projects, PROJECT, COMPANY, null)).rejects.toThrow("not_found: this project has no folder");
    await expect(resolveWorkspace(none.projects, OTHER_PROJECT, COMPANY, null)).rejects.toThrow("not_found: project not found in this company");
  });
});

describe("the core's answer about a project's folders", () => {
  /** The plugin over the usual project, on a clock the test moves, with the core's two lookups counted. */
  async function counted(opts: { secondWorkspace?: boolean } = {}) {
    const harness = createTestHarness({ manifest, config: {} });
    harness.seed({
      accessMembers: MEMBERS,
      projects: [project(PROJECT, COMPANY, "Smoke"), project(HIDDEN_PROJECT, COMPANY, "Vault"), project(OTHER_PROJECT, OTHER_COMPANY, "Elsewhere")],
      projectWorkspaces: [
        { id: `${PROJECT}:managed`, projectId: PROJECT, name: "Smoke", path: root, repoUrl: null, repoRef: null, defaultRef: null, isPrimary: true, createdAt: "2026-01-01", updatedAt: "2026-01-01" },
        ...(opts.secondWorkspace ? [{ id: "ws-2", projectId: PROJECT, name: "Second", path: secondRoot, repoUrl: null, repoRef: null, defaultRef: null, isPrimary: false, createdAt: "2026-01-01", updatedAt: "2026-01-01" }] : []),
        { id: `${HIDDEN_PROJECT}:managed`, projectId: HIDDEN_PROJECT, name: "Vault", path: hiddenRoot, repoUrl: null, repoRef: null, defaultRef: null, isPrimary: true, createdAt: "2026-01-01", updatedAt: "2026-01-01" },
      ],
    });
    const clock = { at: 1_000_000 };
    const primary = vi.spyOn(harness.ctx.projects, "getPrimaryWorkspace");
    const listed = vi.spyOn(harness.ctx.projects, "listWorkspaces");
    const plugin = createFilesPlugin({ policyReader: createPolicyReader({ dir: policyDir, checkMs: 0 }), now: () => clock.at });
    await plugin.definition.setup(harness.ctx);
    const act = <T,>(key: string, params: Record<string, unknown>, actor = ADMIN, companyId = COMPANY) =>
      harness.performAction<T>(key, { projectId: PROJECT, ...params }, { actor, companyId });
    return { act, clock, primary, listed };
  }

  it("is asked once for a burst of requests about one project, and the other workspaces are not listed to open the primary", async () => {
    const { act, clock, primary, listed } = await counted({ secondWorkspace: true });
    await writeFile(path.join(root, "a.txt"), "a");
    // The Files tab's own calls, and an HTML preview reading the files a page uses.
    await act("files.list", { path: "", workspaceId: `${PROJECT}:managed` });
    for (let i = 0; i < 9; i += 1) await act("files.read", { path: "a.txt", workspaceId: `${PROJECT}:managed` });
    expect(primary).toHaveBeenCalledTimes(1);
    expect(listed).not.toHaveBeenCalled();
    // The tab's folder picker, and a request for the second workspace, list them, once.
    await act("files.workspaces", {});
    await act("files.list", { path: "", workspaceId: "ws-2" });
    expect(listed).toHaveBeenCalledTimes(1);
    expect(primary).toHaveBeenCalledTimes(1);
    // Asked again once the answer is WORKSPACE_MEMO_MS old.
    clock.at += WORKSPACE_MEMO_MS - 1;
    await act("files.read", { path: "a.txt" });
    expect(primary).toHaveBeenCalledTimes(1);
    clock.at += 1;
    await act("files.read", { path: "a.txt" });
    expect(primary).toHaveBeenCalledTimes(2);
  });

  it("still checks each person on each request: a kept answer never lets in a role, a group or a company that is refused", async () => {
    const { act, primary } = await counted();
    await writeFile(path.join(root, "a.txt"), "a");
    await writeFile(path.join(hiddenRoot, "secret.txt"), "s");
    // The admin's requests keep both projects' answers.
    expect(await act("files.read", { path: "a.txt" })).toMatchObject({ content: "a" });
    expect(await act("files.read", { path: "secret.txt", projectId: HIDDEN_PROJECT })).toMatchObject({ content: "s" });
    await restrict({ [PROJECT]: ["member-1", "viewer-1"] });
    await expect(act("files.read", { path: "secret.txt", projectId: HIDDEN_PROJECT }, MEMBER)).rejects.toThrow("forbidden: this project is outside what you can see");
    await expect(act("files.write", { path: "a.txt", content: "b" }, VIEWER)).rejects.toThrow("forbidden");
    await expect(act("files.list", { path: "" }, STRANGER)).rejects.toThrow("forbidden");
    // Another company's scope asks the core for its own answer, which does not have the project.
    await expect(act("files.list", { path: "" }, STRANGER, OTHER_COMPANY)).rejects.toThrow("not_found");
    expect(await act<{ canRead: boolean; workspaces: unknown[] }>("files.workspaces", { projectId: HIDDEN_PROJECT }, MEMBER)).toMatchObject({ canRead: false, workspaces: [] });
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("a");
    expect(primary.mock.calls.filter(([, companyId]) => companyId === COMPANY)).toHaveLength(2);
  });

  it("opens a folder the core moved once the kept answer is WORKSPACE_MEMO_MS old, and keeps no failed lookup", async () => {
    const { act, clock, primary } = await counted();
    await writeFile(path.join(secondRoot, "moved.txt"), "m");
    expect((await act<{ entries: unknown[] }>("files.list", { path: "" })).entries).toEqual([]);
    const moved = { id: "ws-moved", projectId: PROJECT, name: "Moved", path: secondRoot, repoUrl: null, repoRef: null, defaultRef: null, isPrimary: true, createdAt: "2026-01-01", updatedAt: "2026-01-01" };
    primary.mockResolvedValue(moved);
    expect((await act<{ entries: unknown[] }>("files.list", { path: "" })).entries).toEqual([]);
    clock.at += WORKSPACE_MEMO_MS;
    expect((await act<{ entries: Array<{ name: string }> }>("files.list", { path: "" })).entries.map((entry) => entry.name)).toEqual(["moved.txt"]);
    clock.at += WORKSPACE_MEMO_MS;
    primary.mockRejectedValueOnce(new Error("host unavailable"));
    await expect(act("files.list", { path: "" })).rejects.toThrow("host unavailable");
    expect((await act<{ entries: Array<{ name: string }> }>("files.list", { path: "" })).entries.map((entry) => entry.name)).toEqual(["moved.txt"]);
  });
});

describe("lifecycle", () => {
  it("reports health only once setup has run, and the manifest declares the two project slots", async () => {
    const plugin = createFilesPlugin({});
    expect(await plugin.definition.onHealth?.()).toMatchObject({ status: "degraded" });
    const harness = createTestHarness({ manifest, config: {} });
    await plugin.definition.setup(harness.ctx);
    expect(await plugin.definition.onHealth?.()).toMatchObject({ status: "ok" });
    await plugin.definition.onShutdown?.();
    expect(await plugin.definition.onHealth?.()).toMatchObject({ status: "degraded" });
    expect(manifest.ui?.slots?.map((slot) => [slot.type, slot.exportName, slot.entityTypes])).toEqual([
      ["detailTab", "ProjectFilesTab", ["project"]],
      ["projectSidebarItem", "ProjectSidebarItem", ["project"]],
      ["globalToolbarButton", "GlobalFilesButton", undefined],
    ]);
    expect(manifest.capabilities).toContain("ui.action.register");
    expect(manifest.capabilities).toContain("issues.read");
  });
});

describe("project-file tools for assistant connections", () => {
  const PREFIX = "KYO";
  const REQUEST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const reqId = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`;
  type Api = NonNullable<ReturnType<typeof createFilesPlugin>["definition"]["onApiRequest"]>;

  function input(routeKey: string, body: unknown, userId = "admin-1", companyId = COMPANY): Parameters<Api>[0] {
    return { routeKey, method: routeKey === "mcp.tools" ? "GET" : "POST", path: "/", params: {}, query: {}, body, actor: { actorType: "user", actorId: userId, userId }, companyId, headers: {} };
  }

  async function mcp() {
    const made = await setup();
    made.harness.seed({ companies: [{ id: COMPANY, name: "Kyoube", issuePrefix: PREFIX } as never] });
    const api = made.plugin.definition.onApiRequest!;
    const call = (tool: string, args: Record<string, unknown>, userId = "admin-1", companyId = COMPANY) =>
      api(input("mcp.call", { companyId, tool, arguments: { projectId: PROJECT, requestId: REQUEST, ...args } }, userId, companyId));
    return { ...made, api, call };
  }

  it("declares the MCP routes and capabilities", () => {
    expect(manifest.version).toBe("0.6.0");
    expect(manifest.apiRoutes?.map((route) => [route.routeKey, route.auth])).toEqual([["mcp.tools", "board"], ["mcp.call", "board"]]);
    expect(manifest.capabilities).toContain("api.routes.register");
    expect(manifest.capabilities).toContain("companies.read");
    expect(PLUGIN_VERSION).toBe("0.6.0");
  });

  it("answers 503 before setup and 404 for an unknown route", async () => {
    const fresh = createFilesPlugin({});
    expect(await fresh.definition.onApiRequest!(input("mcp.tools", undefined))).toMatchObject({ status: 503 });
    const { api } = await mcp();
    expect(await api(input("nope", undefined))).toEqual({ status: 404, body: { error: "unknown route nope", code: "not_found" } });
  });

  it("lists the tools with the plugin version", async () => {
    const { api } = await mcp();
    const response = await api(input("mcp.tools", undefined));
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ version: "0.6.0" });
    expect((response.body as { tools: unknown[] }).tools).toHaveLength(8);
  });

  it("an admin writes, reads and edits through mcp.call", async () => {
    const { call, harness } = await mcp();
    const body = (r: { body?: unknown }) => r.body as { outcome: string; data?: Record<string, unknown> };
    expect(body(await call("kyoubeai_files_create_folder", { requestId: reqId(1), path: "docs" })).outcome).toBe("completed");
    expect(body(await call("kyoubeai_files_write", { requestId: reqId(2), path: "docs/a.md", content: "hello secret-word world" })).outcome).toBe("completed");
    const read = body(await call("kyoubeai_files_read", { path: "docs/a.md" }));
    expect(read.outcome).toBe("completed");
    expect(JSON.stringify(read)).toContain("hello secret-word world");
    expect(body(await call("kyoubeai_files_edit", { requestId: reqId(3), path: "docs/a.md", oldText: "hello", newText: "bye" })).outcome).toBe("completed");
    expect(await readFile(path.join(root, "docs", "a.md"), "utf8")).toBe("bye secret-word world");
    const lines = harness.activity.map((entry) => entry.message);
    expect(lines.some((line) => line.includes("saved docs/a.md"))).toBe(true);
    expect(lines.some((line) => line.includes("edited docs/a.md"))).toBe(true);
    expect(lines.some((line) => line.includes("secret-word"))).toBe(false);
  });

  it("a tool's write that was made answers completed even when the activity log refuses it", async () => {
    const { call, harness } = await mcp();
    vi.spyOn(harness.ctx.activity, "log").mockRejectedValue(new Error("activity store unavailable"));
    const response = await call("kyoubeai_files_write", { requestId: reqId(9), path: "a.md", content: "hi" });
    expect(response.body).toMatchObject({ outcome: "completed", data: { path: "a.md", kind: "file", size: 2 } });
    expect(await readFile(path.join(root, "a.md"), "utf8")).toBe("hi");
    expect(harness.logs).toContainEqual(expect.objectContaining({ level: "warn", meta: expect.objectContaining({ operation: "saved", path: "a.md" }) }));
  });

  it("a viewer is refused a write", async () => {
    const { call } = await mcp();
    const response = await call("kyoubeai_files_write", { path: "x.md", content: "x" }, "viewer-1");
    expect(response.body).toMatchObject({ outcome: "rejected", code: "forbidden", status: 403 });
    expect((response.body as { message: string }).message).toMatch(/owner|admin|operator|member/);
  });

  it("need-to-know hides a project over MCP without naming its folder", async () => {
    const { api } = await mcp();
    await restrict({ [PROJECT]: ["member-1"] });
    const response = await api(input("mcp.call", { companyId: COMPANY, tool: "kyoubeai_files_list", arguments: { projectId: HIDDEN_PROJECT } }, "member-1"));
    expect(response.body).toMatchObject({ outcome: "rejected", status: 403, message: "forbidden: this project is outside what you can see" });
    expect(JSON.stringify(response.body)).not.toContain(hiddenRoot);
    expect(JSON.stringify(response.body)).not.toContain(base);
  });

  it("a project from another company is not found, without a path", async () => {
    const { call } = await mcp();
    const response = await call("kyoubeai_files_list", { projectId: OTHER_PROJECT });
    expect(response.body).toMatchObject({ outcome: "rejected", code: "not_found" });
    expect(JSON.stringify(response.body)).not.toContain(base);
  });

  it("lists folders for a viewer as read-only, without server paths", async () => {
    const { call } = await mcp();
    const response = await call("kyoubeai_files_folders", {}, "viewer-1");
    const data = (response.body as { data: { canRead: boolean; canWrite: boolean; workspaces: Array<Record<string, unknown>> } }).data;
    expect(data).toMatchObject({ canRead: true, canWrite: false });
    expect(data.workspaces.length).toBeGreaterThan(0);
    for (const workspace of data.workspaces) expect(workspace).not.toHaveProperty("path");
    expect(JSON.stringify(response.body)).not.toContain(base);
  });

  it("never answers canWrite for a project hidden from the person", async () => {
    const { call } = await mcp();
    await restrict({ [PROJECT]: ["member-1"] });
    const hidden = await call("kyoubeai_files_folders", { projectId: HIDDEN_PROJECT }, "member-1");
    expect((hidden.body as { data: unknown }).data).toMatchObject({ role: "member", canRead: false, canWrite: false, workspaces: [] });
    const visible = await call("kyoubeai_files_folders", {}, "member-1");
    expect((visible.body as { data: unknown }).data).toMatchObject({ canRead: true, canWrite: true });
  });

  it("the link carries the company prefix", async () => {
    const { call } = await mcp();
    await writeFile(path.join(root, "pic.bin"), Buffer.from([0, 1, 2, 255, 254, 0, 0, 9]));
    const response = await call("kyoubeai_files_read", { path: "pic.bin" });
    expect(JSON.stringify(response.body)).toContain(`/${PREFIX}/projects/${PROJECT}?tab=`);
  });
});
