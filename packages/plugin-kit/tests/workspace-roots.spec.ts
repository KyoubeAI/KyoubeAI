import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isPlainAbsolutePath, refusedRootReason, withoutTrailingSlash } from "../src/worker/index.js";

/**
 * The cases the Files plugin (plugins/kyoube-files/tests/workspace-roots.spec.ts) and `kyoube doctor`
 * (docker/bootstrap/tests/doctor.spec.ts) are held to as well: both read this table.
 */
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

describe("isPlainAbsolutePath", () => {
  it("is an absolute path that normalising leaves as it is, one trailing slash allowed", () => {
    expect(isPlainAbsolutePath("/srv/work")).toBe(true);
    expect(isPlainAbsolutePath("/srv/work/")).toBe(true);
    expect(isPlainAbsolutePath("/")).toBe(true);
  });

  it("is not a relative path, nor one with a dot, dot-dot or empty segment", () => {
    for (const folder of ["srv/work", "", "/srv/./work", "/srv/../work", "/srv//work", "/srv/work//", "/srv/work/."]) {
      expect(isPlainAbsolutePath(folder)).toBe(false);
    }
  });
});

describe("withoutTrailingSlash", () => {
  it("drops one trailing slash and keeps the root", () => {
    expect(withoutTrailingSlash("/srv/work/")).toBe("/srv/work");
    expect(withoutTrailingSlash("/srv/work")).toBe("/srv/work");
    expect(withoutTrailingSlash("/")).toBe("/");
    expect(withoutTrailingSlash("/srv//")).toBe("/srv/");
  });
});
