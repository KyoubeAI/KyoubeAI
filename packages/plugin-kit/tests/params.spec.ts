import { describe, expect, it } from "vitest";
import { paramReaders, SCOPE_MISMATCH_MESSAGE } from "../src/worker/index.js";

/** A plugin's own "invalid" error, as the Terminal, Files and Apps plugins each throw one. */
class InvalidError extends Error {
  readonly code = "invalid";
  constructor(message: string) {
    super(`invalid: ${message}`);
  }
}

const readers = paramReaders((message) => new InvalidError(message));

function refusal(fn: () => unknown): InvalidError {
  try {
    fn();
  } catch (error) {
    return error as InvalidError;
  }
  throw new Error("did not throw");
}

describe("paramReaders: str", () => {
  it("answers a non-empty string", () => {
    expect(readers.str({ path: "a/b" }, "path")).toBe("a/b");
  });

  it("refuses a missing, empty or non-string value with the plugin's own error", () => {
    for (const params of [{}, { path: "" }, { path: null }, { path: 7 }, { path: ["a"] }]) {
      const error = refusal(() => readers.str(params, "path"));
      expect(error).toBeInstanceOf(InvalidError);
      expect(error.message).toBe("invalid: path is required");
    }
  });
});

describe("paramReaders: optionalStr", () => {
  it("answers a string, the empty one included, and undefined when absent or null", () => {
    expect(readers.optionalStr({ note: "hi" }, "note")).toBe("hi");
    expect(readers.optionalStr({ note: "" }, "note")).toBe("");
    expect(readers.optionalStr({}, "note")).toBeUndefined();
    expect(readers.optionalStr({ note: null }, "note")).toBeUndefined();
  });

  it("refuses anything else", () => {
    for (const note of [5, true, {}, ["x"]]) expect(refusal(() => readers.optionalStr({ note }, "note")).message).toBe("invalid: note must be a string");
  });
});

describe("paramReaders: optionalNumber", () => {
  it("answers a finite number, and undefined when absent or null", () => {
    expect(readers.optionalNumber({ at: 0 }, "at")).toBe(0);
    expect(readers.optionalNumber({ at: -2.5 }, "at")).toBe(-2.5);
    expect(readers.optionalNumber({}, "at")).toBeUndefined();
    expect(readers.optionalNumber({ at: null }, "at")).toBeUndefined();
  });

  it("refuses a numeric string, NaN and the infinities", () => {
    for (const at of ["5", Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, {}]) {
      expect(refusal(() => readers.optionalNumber({ at }, "at")).message).toBe("invalid: at must be a number");
    }
  });
});

describe("paramReaders: clampInt", () => {
  it("answers the fallback when the value is absent or null", () => {
    expect(readers.clampInt(undefined, "cols", 80, 20, 500)).toBe(80);
    expect(readers.clampInt(null, "cols", 80, 20, 500)).toBe(80);
  });

  it("floors and holds the value between min and max, a numeric string included", () => {
    expect(readers.clampInt(100.9, "cols", 80, 20, 500)).toBe(100);
    expect(readers.clampInt(5, "cols", 80, 20, 500)).toBe(20);
    expect(readers.clampInt(9_999, "cols", 80, 20, 500)).toBe(500);
    expect(readers.clampInt("120", "cols", 80, 20, 500)).toBe(120);
    expect(readers.clampInt("", "cols", 80, 20, 500)).toBe(20);
  });

  it("refuses what is not a number", () => {
    for (const value of ["wide", Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(refusal(() => readers.clampInt(value, "cols", 80, 20, 500)).message).toBe("invalid: cols must be a number");
    }
  });
});

describe("paramReaders: companyOf", () => {
  it("takes the host's company scope", () => {
    expect(readers.companyOf({ companyId: "c1" }, {})).toBe("c1");
    expect(readers.companyOf({ companyId: "c1" }, { companyId: "c1" })).toBe("c1");
    expect(readers.companyOf({ companyId: "c1" }, { companyId: "" })).toBe("c1");
  });

  it("falls back to the caller's companyId only when the host did not scope the call", () => {
    expect(readers.companyOf({ companyId: null }, { companyId: "c2" })).toBe("c2");
    expect(readers.companyOf({}, { companyId: "c2" })).toBe("c2");
  });

  it("refuses a caller's companyId that is not the host's scope", () => {
    expect(refusal(() => readers.companyOf({ companyId: "c1" }, { companyId: "c2" })).message).toBe(`invalid: ${SCOPE_MISMATCH_MESSAGE}`);
    expect(SCOPE_MISMATCH_MESSAGE).toBe("companyId does not match the authorized company scope");
  });

  it("says the mismatch in the plugin's own words when it has them", () => {
    const own = paramReaders((message) => new InvalidError(message), { scopeMismatch: "companyId does not match the authorised company" });
    expect(refusal(() => own.companyOf({ companyId: "c1" }, { companyId: "c2" })).message).toBe("invalid: companyId does not match the authorised company");
  });

  it("refuses a call with no company at all", () => {
    for (const params of [{}, { companyId: "" }, { companyId: 7 }]) {
      expect(refusal(() => readers.companyOf({ companyId: null }, params)).message).toBe("invalid: companyId is required");
    }
  });
});
