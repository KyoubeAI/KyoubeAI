import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_KYOUBE_HOME, readKyoubeHome, refusedRootReason } from "../src/workspace-roots.js";

describe("refusedRootReason", () => {
  const home = "/kyoubeai";

  it("refuses the root, the home and every folder above it", () => {
    expect(refusedRootReason("/", home)).toBe("the server's root folder");
    expect(refusedRootReason("/kyoubeai", home)).toBe("the KyoubeAI home or a folder above it");
    expect(refusedRootReason("/kyoubeai/", home)).toBe("the KyoubeAI home or a folder above it");
    expect(refusedRootReason("/srv/../kyoubeai", home)).toBe("the KyoubeAI home or a folder above it");
    expect(refusedRootReason("/srv/data", "/srv/data/kyoube-home")).toBe("the KyoubeAI home or a folder above it");
  });

  it("refuses <home>/kyoube and the hidden folders directly under the home, with everything inside them", () => {
    expect(refusedRootReason("/kyoubeai/kyoube", home)).toBe("KyoubeAI's own settings folder");
    expect(refusedRootReason("/kyoubeai/kyoube/visibility", home)).toBe("KyoubeAI's own settings folder");
    for (const hidden of [".claude", ".codex", ".hermes", ".ssh", ".config", ".local", ".x"]) {
      expect(refusedRootReason(`/kyoubeai/${hidden}`, home)).toBe("a hidden folder of the KyoubeAI home");
      expect(refusedRootReason(`/kyoubeai/${hidden}/projects`, home)).toBe("a hidden folder of the KyoubeAI home");
    }
  });

  it("opens every other folder, including ones whose names only start like a refused one", () => {
    expect(refusedRootReason("/kyoubeai/instances/default/projects/c1/p1/_default", home)).toBeNull();
    expect(refusedRootReason("/kyoubeai/work", home)).toBeNull();
    expect(refusedRootReason("/kyoubeai/work/.git", home)).toBeNull();
    expect(refusedRootReason("/kyoubeai/kyoubex", home)).toBeNull();
    expect(refusedRootReason("/kyoubeai/..data", home)).toBe("a hidden folder of the KyoubeAI home");
    expect(refusedRootReason("/kyoubeai-other", home)).toBeNull();
    expect(refusedRootReason("/srv/projects/acme", home)).toBeNull();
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
