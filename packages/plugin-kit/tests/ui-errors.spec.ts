// The union of the Terminal (tests/error-code.spec.ts) and Apps (tests/unit/format.spec.ts) specs
// of bridgeErrorMessage, and the Terminal spec of errorCodeFrom with its codes passed in.
import { describe, expect, it } from "vitest";
import { bridgeErrorMessage, errorCodeFrom } from "../src/ui/index.js";

const TERMINAL_CODES = ["forbidden", "not_found", "limit", "closed", "invalid"] as const;
const FILES_CODES = ["forbidden", "not_found", "invalid", "conflict", "exists", "limit"] as const;

describe("bridgeErrorMessage", () => {
  // Ruling P3-R17: `usePluginAction` rejects with a plain `PluginBridgeError` object literal, never
  // an `Error`, so `String(error)` would render "[object Object]".
  it("reads the message out of the host's plain rejection object", () => {
    expect(bridgeErrorMessage({ code: "WORKER_ERROR", message: "forbidden: owner or admin role required" })).toBe("forbidden: owner or admin role required");
    expect(bridgeErrorMessage({ code: "WORKER_ERROR", message: "forbidden: viewers cannot write" })).toBe("forbidden: viewers cannot write");
    expect(bridgeErrorMessage({ code: "TIMEOUT", message: "the worker did not answer", details: undefined })).toBe("the worker did not answer");
  });

  it("still reads an Error, a bare string, and anything else", () => {
    expect(bridgeErrorMessage(new Error("boom"))).toBe("boom");
    expect(bridgeErrorMessage("plain text")).toBe("plain text");
    expect(bridgeErrorMessage(undefined)).toBe("error");
    expect(bridgeErrorMessage(null)).toBe("error");
    expect(bridgeErrorMessage({ code: "UNKNOWN" })).toBe("error");
    expect(bridgeErrorMessage({ message: 42 })).toBe("error");
    expect(bridgeErrorMessage("")).toBe("error");
    expect(bridgeErrorMessage(new Error(""))).toBe("error");
  });
});

describe("errorCodeFrom", () => {
  it("extracts the code from a bare '<code>: <text>' message", () => {
    expect(errorCodeFrom(new Error("forbidden: this session belongs to another user"), TERMINAL_CODES)).toBe("forbidden");
  });

  it("extracts the code from a message the host wrapped with its own prefix", () => {
    expect(errorCodeFrom(new Error("Plugin action failed: forbidden: this session belongs to another user"), TERMINAL_CODES)).toBe("forbidden");
  });

  it('returns "error" when the message contains no known code', () => {
    expect(errorCodeFrom(new Error("Something went wrong"), TERMINAL_CODES)).toBe("error");
  });

  it('returns "error" for a non-Error value', () => {
    expect(errorCodeFrom({ weird: true }, TERMINAL_CODES)).toBe("error");
  });

  it('returns "error" for undefined', () => {
    expect(errorCodeFrom(undefined, TERMINAL_CODES)).toBe("error");
  });

  it("reads the code out of the host's plain rejection object, not its [object Object] string", () => {
    expect(errorCodeFrom({ code: "WORKER_ERROR", message: "forbidden: owner or admin role required" }, TERMINAL_CODES)).toBe("forbidden");
  });

  it("finds only the plugin's own codes, the leftmost first, as whole words", () => {
    expect(errorCodeFrom(new Error("exists: a file with that name exists"), FILES_CODES)).toBe("exists");
    expect(errorCodeFrom(new Error("exists: a file with that name exists"), TERMINAL_CODES)).toBe("error");
    expect(errorCodeFrom(new Error("closed: the session is closed"), TERMINAL_CODES)).toBe("closed");
    expect(errorCodeFrom(new Error("closed: the session is closed"), FILES_CODES)).toBe("error");
    expect(errorCodeFrom(new Error("invalid: the limit is 10"), FILES_CODES)).toBe("invalid");
    expect(errorCodeFrom(new Error("limit: 3 is the invalid count"), FILES_CODES)).toBe("limit");
    expect(errorCodeFrom(new Error("unforbidden: not a code"), FILES_CODES)).toBe("error");
    expect(errorCodeFrom(new Error("forbidden: no"), [])).toBe("error");
  });
});
