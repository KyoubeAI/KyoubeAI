import { existsSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_KYOUBE_HOME, judgeWorkspaceRoot, opensAsJudged, readKyoubeHome, refusedRootReason } from "../src/workspace-roots.js";

/** The cases the Files plugin and `kyoube doctor` (docker/bootstrap/src/commands/doctor.ts) must agree on. */
interface RootCase { path: string; companyId: string; projectId: string; home: string; refused: boolean; why: string }
const cases = JSON.parse(readFileSync(new URL("./fixtures/workspace-root-cases.json", import.meta.url), "utf8")) as RootCase[];

describe("refusedRootReason", () => {
  it.each(cases)("'$path' for project '$projectId' of company '$companyId' in $home: refused=$refused ($why)", (rootCase) => {
    const reason = refusedRootReason(rootCase.path, rootCase.home, rootCase.companyId, rootCase.projectId);
    if (rootCase.refused) expect(reason).toEqual(expect.any(String));
    else expect(reason).toBeNull();
  });

  it("says which kind of folder it refused, never which folder", () => {
    const company = "6f1c0a2e-5b7d-4c3e-9a1f-2b3c4d5e6f70";
    const project = "8a7b6c5d-4e3f-4a2b-9c1d-0e1f2a3b4c5d";
    const other = "0d9e8f7a-1b2c-4d3e-8f4a-5b6c7d8e9f01";
    const reason = (folder: string) => refusedRootReason(folder, "/kyoubeai", company, project);
    expect(reason("srv/work")).toBe("not a plain absolute path");
    expect(reason("/var/run/../kyoubeai/instances/default/secrets")).toBe("not a plain absolute path");
    expect(reason("/")).toBe("the server's root folder");
    expect(reason("/kyoubeai")).toBe("the KyoubeAI home or a folder above it");
    expect(reason("/kyoubeai/kyoube/keys")).toBe("KyoubeAI's own settings folder");
    expect(reason("/kyoubeai/.claude")).toBe("a hidden folder of the KyoubeAI home");
    expect(reason("/kyoubeai/instances/default/secrets")).toBe("the core's own folder, outside this project's own folders");
    expect(reason(`/kyoubeai/instances/default/projects/${other}/p1`)).toBe("the core's own folder, outside this project's own folders");
    expect(reason("/proc/1")).toBe("a system folder of the server");
    expect(reason("/app/server/dist")).toBe("the server's own program files or a folder above them");
    expect(reason("/opt/kyoube/visibility")).toBe("the server's own program files or a folder above them");
    expect(reason("/opt")).toBe("the server's own program files or a folder above them");
    expect(reason("/kyoubeai/Instances/default/secrets")).toBe("the core's own folder, outside this project's own folders");
    expect(reason("/kyoubeai/Kyoube")).toBe("KyoubeAI's own settings folder");
    for (const text of cases.map((rootCase) => refusedRootReason(rootCase.path, rootCase.home, rootCase.companyId, rootCase.projectId)).filter((text) => text !== null)) {
      expect(text).not.toMatch(/\/|[0-9a-f]{8}-/);
    }
  });
});

describe("judgeWorkspaceRoot on disk", () => {
  const company = "6f1c0a2e-5b7d-4c3e-9a1f-2b3c4d5e6f70";
  const project = "8a7b6c5d-4e3f-4a2b-9c1d-0e1f2a3b4c5d";
  let base: string;
  let home: string;
  let secrets: string;
  let managed: string;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), "kyoube-roots-")));
    home = path.join(base, "kyoubeai");
    secrets = path.join(home, "instances", "default", "secrets");
    managed = path.join(home, "instances", "default", "projects", company, project, "_default");
    await mkdir(secrets, { recursive: true });
    await mkdir(managed, { recursive: true });
    await writeFile(path.join(secrets, "master.key"), "key");
    // As in the image, where /var/run is a link to /run.
    await mkdir(path.join(base, "run"));
    await mkdir(path.join(base, "var"));
    await symlink("../run", path.join(base, "var", "run"));
    await symlink(secrets, path.join(base, "link-to-secrets"));
    await symlink(secrets, path.join(managed, "keys"));
    await mkdir(path.join(base, "work"));
    await symlink(path.join(base, "work"), path.join(base, "work-link"));
  });
  afterEach(async () => { await rm(base, { recursive: true, force: true }); });

  it("refuses a link followed by .., which the disk would resolve into the secrets folder", async () => {
    // What the kernel opens for this spelling: <base>/var/run -> <base>/run, then .. -> <base>.
    // (Spelled as a string: path.join would collapse the .. as text, which is the mistake under test.)
    expect(await realpath(`${base}/var/run/../kyoubeai/instances/default/secrets`)).toBe(secrets);
    expect(await judgeWorkspaceRoot(`${base}/var/run/../kyoubeai/instances/default/secrets`, home, company, project)).toEqual({ refused: "not a plain absolute path" });
  });

  it("refuses a link to a refused folder, wherever the link is", async () => {
    expect(await judgeWorkspaceRoot(path.join(base, "link-to-secrets"), home, company, project)).toEqual({ refused: "the core's own folder, outside this project's own folders" });
    expect(await judgeWorkspaceRoot(path.join(managed, "keys"), home, company, project)).toEqual({ refused: "the core's own folder, outside this project's own folders" });
  });

  it("answers the folder as the disk resolves it, which is what is opened", async () => {
    expect(await judgeWorkspaceRoot(path.join(base, "work-link"), home, company, project)).toEqual({ root: path.join(base, "work") });
    expect(await judgeWorkspaceRoot(`${path.join(base, "work-link")}/`, home, company, project)).toEqual({ root: path.join(base, "work") });
    expect(await judgeWorkspaceRoot(managed, home, company, project)).toEqual({ root: managed });
  });

  it("allows a folder not made yet under an existing parent, as the real parent with the missing rest", async () => {
    expect(await judgeWorkspaceRoot(path.join(base, "work-link", "not", "made", "yet"), home, company, project)).toEqual({ root: path.join(base, "work", "not", "made", "yet") });
    expect(await judgeWorkspaceRoot(path.join(managed, "next"), home, company, project)).toEqual({ root: path.join(managed, "next") });
  });

  it("refuses a folder behind more links than the system follows in one go, which half-resolved would open the secrets folder", async () => {
    for (const repo of [path.join(managed, "..", "some-repo"), path.join(base, "srv", "repo")]) {
      await plantLinkChains(repo, secrets);
      const folder = path.join(repo, "a", "b");
      await expect(realpath(folder), repo).rejects.toMatchObject({ code: "ELOOP" });
      // Half-resolved (the first 30 links followed), the rest of the links lead to the secrets folder.
      expect(await realpath(path.join(repo, "d", "b")), repo).toBe(secrets);
      expect(await judgeWorkspaceRoot(folder, home, company, project), repo).toEqual({ refused: "a path that cannot be resolved" });
    }
  });

  it("refuses such a folder wherever its links lead: what cannot be resolved cannot be judged", async () => {
    const repo = path.join(base, "srv", "repo");
    await plantLinkChains(repo, path.join(base, "work"));
    expect(await judgeWorkspaceRoot(path.join(repo, "a", "b"), home, company, project)).toEqual({ refused: "a path that cannot be resolved" });
  });

  it.skipIf(process.getuid?.() === 0)("refuses a folder under a folder it may not look into", async () => {
    const locked = path.join(base, "locked");
    await mkdir(path.join(locked, "inside"), { recursive: true });
    await chmod(locked, 0o000);
    try {
      await expect(realpath(path.join(locked, "inside"))).rejects.toMatchObject({ code: "EACCES" });
      expect(await judgeWorkspaceRoot(path.join(locked, "inside"), home, company, project)).toEqual({ refused: "a path that cannot be resolved" });
    } finally {
      await chmod(locked, 0o700);
    }
  });

  it("refuses a folder under a file", async () => {
    await writeFile(path.join(base, "file.txt"), "not a folder");
    await expect(realpath(path.join(base, "file.txt", "x"))).rejects.toMatchObject({ code: "ENOTDIR" });
    expect(await judgeWorkspaceRoot(path.join(base, "file.txt", "x"), home, company, project)).toEqual({ refused: "a path that cannot be resolved" });
  });

  // The image's /opt is a real folder; so is the test machine's, where /opt/kyoube need not exist.
  it.skipIf(!existsSync("/opt") || realpathSync("/opt") !== "/opt")("refuses a link that leads into the server's program files", async () => {
    await symlink("/opt", path.join(base, "opt-link"));
    expect(await judgeWorkspaceRoot(path.join(base, "opt-link", "kyoube", "visibility"), home, company, project)).toEqual({ refused: "the server's own program files or a folder above them" });
    expect(await judgeWorkspaceRoot(path.join(base, "opt-link"), home, company, project)).toEqual({ refused: "the server's own program files or a folder above them" });
    await symlink("/opt/kyoube/visibility", path.join(base, "visibility-link"));
    expect(await judgeWorkspaceRoot(path.join(base, "visibility-link"), home, company, project)).toEqual({ refused: expect.any(String) });
  });

  it("refuses a folder through a link that leads nowhere yet, which could later lead anywhere", async () => {
    await symlink(path.join(base, "nowhere"), path.join(base, "dangling"));
    expect(await judgeWorkspaceRoot(path.join(base, "dangling"), home, company, project)).toEqual({ refused: "a path that cannot be resolved" });
    expect(await judgeWorkspaceRoot(path.join(base, "dangling", "x"), home, company, project)).toEqual({ refused: "a path that cannot be resolved" });
  });
});

describe("opensAsJudged", () => {
  let base: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), "kyoube-opens-")));
    await mkdir(path.join(base, "work"));
    await symlink(path.join(base, "work"), path.join(base, "work-link"));
    await symlink(path.join(base, "nowhere"), path.join(base, "dangling"));
  });
  afterEach(async () => { await rm(base, { recursive: true, force: true }); });

  it("is true for a folder the disk resolves to itself, or one with nothing of it made yet", async () => {
    expect(await opensAsJudged(path.join(base, "work"))).toBe(true);
    expect(await opensAsJudged(path.join(base, "work", "not", "made"))).toBe(true);
  });

  it("is false for a folder the disk would resolve elsewhere, or not at all", async () => {
    expect(await opensAsJudged(path.join(base, "work-link"))).toBe(false);
    expect(await opensAsJudged(path.join(base, "dangling"))).toBe(false);
    expect(await opensAsJudged(path.join(base, "dangling", "x"))).toBe(false);
    await plantLinkChains(path.join(base, "repo"), path.join(base, "work"));
    expect(await opensAsJudged(path.join(base, "repo", "a", "b"))).toBe(false);
  });
});

/**
 * A "repository" of relative links, as a clone keeps them: `a -> l1 -> ... -> l29 -> d` (30 links)
 * and `d/b -> m1 -> ... -> m14 -> target` (15 links). `a/b` takes 45 links, more than the 40 the
 * system follows in one go, so it cannot be resolved; `d/b` takes 15 and leads to `target`.
 */
async function plantLinkChains(repo: string, target: string): Promise<void> {
  await mkdir(path.join(repo, "d"), { recursive: true });
  const first = ["a", ...Array.from({ length: 29 }, (_, i) => `l${i + 1}`)];
  for (const [i, name] of first.entries()) await symlink(first[i + 1] ?? "d", path.join(repo, name));
  const second = ["b", ...Array.from({ length: 14 }, (_, i) => `m${i + 1}`)];
  for (const [i, name] of second.entries()) await symlink(second[i + 1] ?? path.relative(path.join(repo, "d"), target), path.join(repo, "d", name));
}

describe("readKyoubeHome", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "kyoube-home-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("reads the home from the Kyoube config", async () => {
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ version: 1, home: "/data/kyoube-home" }));
    expect(await readKyoubeHome(path.join(dir, "config.json"))).toBe("/data/kyoube-home");
  });

  it("falls back to the image's home when the config is missing, broken or has no absolute home", async () => {
    expect(await readKyoubeHome(path.join(dir, "missing.json"))).toBe(DEFAULT_KYOUBE_HOME);
    await writeFile(path.join(dir, "broken.json"), "{not json");
    expect(await readKyoubeHome(path.join(dir, "broken.json"))).toBe(DEFAULT_KYOUBE_HOME);
    await writeFile(path.join(dir, "relative.json"), JSON.stringify({ home: "kyoubeai" }));
    expect(await readKyoubeHome(path.join(dir, "relative.json"))).toBe(DEFAULT_KYOUBE_HOME);
    await writeFile(path.join(dir, "null.json"), "null");
    expect(await readKyoubeHome(path.join(dir, "null.json"))).toBe(DEFAULT_KYOUBE_HOME);
  });
});
