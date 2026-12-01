import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isPlainObject, sha256Hex, UUID_RE } from "../src/worker/index.js";

describe("UUID_RE", () => {
  it("takes a canonical UUID in either case", () => {
    expect(UUID_RE.test("6f1c0a2e-5b7d-4c3e-9a1f-2b3c4d5e6f70")).toBe(true);
    expect(UUID_RE.test("6F1C0A2E-5B7D-4C3E-9A1F-2B3C4D5E6F70")).toBe(true);
  });

  it("refuses any other spelling", () => {
    for (const value of ["", "6f1c0a2e5b7d4c3e9a1f2b3c4d5e6f70", "{6f1c0a2e-5b7d-4c3e-9a1f-2b3c4d5e6f70}", " 6f1c0a2e-5b7d-4c3e-9a1f-2b3c4d5e6f70", "6f1c0a2e-5b7d-4c3e-9a1f-2b3c4d5e6f7g", "PAP-17"]) {
      expect(UUID_RE.test(value)).toBe(false);
    }
  });
});

describe("isPlainObject", () => {
  it("is an object literal or a null-prototype object", () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject({ a: 1 })).toBe(true);
    expect(isPlainObject(Object.create(null))).toBe(true);
  });

  it("is not an array, null, a primitive or a class instance", () => {
    for (const value of [[], null, undefined, "x", 1, true, new Date(), new Map(), new (class Thing {})(), Object.create({ inherited: true })]) {
      expect(isPlainObject(value)).toBe(false);
    }
  });
});

describe("sha256Hex", () => {
  it("is the SHA-256 of the UTF-8 text in lower-case hex", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("héllo")).toBe(createHash("sha256").update(Buffer.from("héllo", "utf8")).digest("hex"));
    expect(sha256Hex("abc")).toMatch(/^[0-9a-f]{64}$/);
  });
});
