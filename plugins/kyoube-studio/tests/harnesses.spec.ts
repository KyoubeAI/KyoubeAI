import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { licensePaths, writeUserSnapshot } from "@kyoube/license";
import { readPolicy, type HarnessRow } from "@kyoube/plugin-kit/harnesses";
import manifest from "../src/manifest.js";
import { createStudioPlugin } from "../src/plugin.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "kyoube-studio-harnesses-")); });
afterEach(() => rm(dir, { recursive: true, force: true }));

async function setup(at = new Date()) {
  await writeUserSnapshot(licensePaths(dir).users, { at: at.toISOString(), users: [
    { id: "admin", name: "Admin", email: "admin@example.org", createdAt: "", isInstanceAdmin: true },
  ] });
  const harness = createTestHarness({ manifest });
  const probe = {
    async which(name: string) { return name === "codex" ? "/usr/local/bin/codex" : name === "claude" ? "/home/.local/bin/claude" : null; },
    async version() { return "0.174.0"; },
  };
  await createStudioPlugin({ harnesses: { dir, root: dir, probe } }).definition.setup(harness.ctx);
  return (key: string, params = {}, userId = "admin") => harness.performAction<HarnessRow[]>(
    "harnesses." + key, params, { actor: { type: "user", userId }, companyId: null });
}

it("shows the active commands, limits managed choices and persists the policy", async () => {
  const act = await setup();
  const rows = await act("status");
  expect(rows).toHaveLength(8);
  expect(rows.find(row => row.name === "codex")).toMatchObject({ policy: "core", version: "0.174.0" });
  expect(rows.find(row => row.name === "claude")?.policy).toBeNull();
  expect(rows.find(row => row.name === "pi")?.path).toBeNull();
  await act("policy", { name: "codex", policy: "automatic" });
  expect(await readPolicy(dir, "codex")).toBe("automatic");
  expect((await act("status")).find(row => row.name === "codex")?.policy).toBe("automatic");
  await expect(act("policy", { name: "claude", policy: "automatic" })).rejects.toThrow(/core commands/);
  await expect(act("policy", { name: "../codex", policy: "core" })).rejects.toThrow(/Invalid/);
  await expect(act("policy", { name: "codex", policy: "latest" })).rejects.toThrow(/Invalid/);
});

it("requires a current instance-admin identity for both actions", async () => {
  const act = await setup();
  await expect(act("status", { userId: "admin" }, "other")).rejects.toThrow(/instance admins/);
  await expect(act("policy", { name: "codex", policy: "automatic" }, "other")).rejects.toThrow(/instance admins/);
  const stale = await setup(new Date(0));
  await expect(stale("policy", { name: "codex", policy: "automatic" })).rejects.toThrow(/fresh/);
  expect(await readPolicy(dir, "codex")).toBe("core");
});
