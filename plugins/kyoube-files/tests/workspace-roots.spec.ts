import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_KYOUBE_HOME, judgeWorkspaceRoot, readKyoubeHome, refusedRootReason } from "../src/workspace-roots.js";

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
    expect(await judgeWorkspaceRoot(path.join(base, "work-link", "not", "made", "yet"), home, company, project)).toEqual({ root: path.join(base, "work", "not", "made", "yet") });
    expect(await judgeWorkspaceRoot(managed, home, company, project)).toEqual({ root: managed });
  });
});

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
