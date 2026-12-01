import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it } from "vitest";
import { DATA_ERROR_CODES } from "../../src/apps/bridge-rules.js";
import type { DataErrorCode } from "../../src/data/errors.js";

/**
 * src/apps/bridge-rules.ts holds the rules the worker and the page's app bridge both apply, so it
 * must stay a module both bundles can load: no imports at all.
 */
describe("bridge rules", () => {
  it("imports nothing, so the UI bundle can read it without reaching the worker", () => {
    const source = readFileSync(new URL("../../src/apps/bridge-rules.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^\s*import\b|\bimport\(|\brequire\(/m);
  });

  it("lists every DataError code, and only those (checked by the typechecker)", () => {
    expectTypeOf<(typeof DATA_ERROR_CODES)[number]>().toEqualTypeOf<DataErrorCode>();
    expect(new Set(DATA_ERROR_CODES).size).toBe(DATA_ERROR_CODES.length);
  });
});
