import { describe, expect, it } from "vitest";
import { canonicalCategory, cleanCategory, MAX_CATEGORY } from "../../src/apps/category.js";
import { DataError } from "../../src/data/errors.js";

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("cleanCategory", () => {
  it("trims the value and turns each run of inner whitespace into one space", () => {
    expect(cleanCategory("  Sales   tools ")).toBe("Sales tools");
    expect(cleanCategory("a\tb\nc")).toBe("a b c"); // tabs/newlines are whitespace, not refused
  });
  it("clears the category for an empty value, null, or \"Other\" in any case", () => {
    expect(cleanCategory("")).toBeNull();
    expect(cleanCategory("   ")).toBeNull();
    expect(cleanCategory(null)).toBeNull();
    expect(cleanCategory("other")).toBeNull();
    expect(cleanCategory(" OTHER ")).toBeNull();
  });
  it("takes up to 32 characters after cleaning", () => {
    expect(MAX_CATEGORY).toBe(32);
    expect(cleanCategory("x".repeat(32))).toBe("x".repeat(32));
    expect(() => cleanCategory("x".repeat(33))).toThrow("category must be at most 32 characters");
    // Characters, not UTF-16 units: 32 emoji fit.
    expect(cleanCategory("📦".repeat(32))).toBe("📦".repeat(32));
    expect(() => cleanCategory("📦".repeat(33))).toThrow("category must be at most 32 characters");
  });
  it("refuses control characters and anything that is not a string or null", () => {
    expect(() => cleanCategory("bad\u0007bell")).toThrow("category must not contain control characters");
    expect(() => cleanCategory(5)).toThrow("category must be a string or null");
    for (const raw of [5, "x".repeat(33), "bad\u0007bell"]) {
      const error = thrownBy(() => cleanCategory(raw));
      expect(error).toBeInstanceOf(DataError);
      expect(error).toMatchObject({ code: "invalid" });
    }
  });
});

describe("canonicalCategory", () => {
  it("keeps the spelling of a category already in use when the value matches it ignoring case", () => {
    expect(canonicalCategory("sales", ["Sales", "Ops"])).toBe("Sales");
    expect(canonicalCategory("Finance", ["Sales"])).toBe("Finance");
  });
});
