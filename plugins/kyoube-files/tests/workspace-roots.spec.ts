import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_KYOUBE_HOME, readKyoubeHome, refusedRootReason } from "../src/workspace-roots.js";

/** The cases the Files plugin and `kyoube doctor` (docker/bootstrap/src/commands/doctor.ts) must agree on. */
interface RootCase { path: string; companyId: string; home: string; refused: boolean; why: string }
const cases = JSON.parse(readFileSync(new URL("./fixtures/workspace-root-cases.json", import.meta.url), "utf8")) as RootCase[];

describe("refusedRootReason", () => {
  it.each(cases)("$path for company '$companyId' in $home: refused=$refused ($why)", (rootCase) => {
    const reason = refusedRootReason(rootCase.path, rootCase.home, rootCase.companyId);
    if (rootCase.refused) expect(reason).toEqual(expect.any(String));
    else expect(reason).toBeNull();
  });

  it("says which kind of folder it refused, never which folder", () => {
    const company = "6f1c0a2e-5b7d-4c3e-9a1f-2b3c4d5e6f70";
    const other = "0d9e8f7a-1b2c-4d3e-8f4a-5b6c7d8e9f01";
    expect(refusedRootReason("/", "/kyoubeai", company)).toBe("the server's root folder");
    expect(refusedRootReason("/kyoubeai", "/kyoubeai", company)).toBe("the KyoubeAI home or a folder above it");
    expect(refusedRootReason("/kyoubeai/kyoube/keys", "/kyoubeai", company)).toBe("KyoubeAI's own settings folder");
    expect(refusedRootReason("/kyoubeai/.claude", "/kyoubeai", company)).toBe("a hidden folder of the KyoubeAI home");
    expect(refusedRootReason("/kyoubeai/instances/default/secrets", "/kyoubeai", company)).toBe("the core's own folder, outside this company's project folders");
    expect(refusedRootReason(`/kyoubeai/instances/default/projects/${other}/p1`, "/kyoubeai", company)).toBe("the core's own folder, outside this company's project folders");
    expect(refusedRootReason("/proc/1", "/kyoubeai", company)).toBe("a system folder of the server");
    for (const text of cases.map((rootCase) => refusedRootReason(rootCase.path, rootCase.home, rootCase.companyId)).filter((reason) => reason !== null)) {
      expect(text).not.toMatch(/\/|[0-9a-f]{8}-/);
    }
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
